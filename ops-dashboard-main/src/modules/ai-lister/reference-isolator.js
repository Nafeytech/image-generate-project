// Preprocessing pipeline for competitor reference photos before they
// are handed to gpt-image-2 as composition references.
//
// Strategy: classify the source as either a STUDIO shot (already on a
// uniform backdrop) or a LIFESTYLE shot (product in a real environment),
// and pick a different preprocessing path for each. Studio shots get a
// gentle color-key normalisation (no ML segmentation) so we don't risk
// chewing edges off frosted glass / chrome / wire frames. Lifestyle
// shots go through @imgly/background-removal-node, since we have to
// physically extract the product from its surroundings anyway.
//
// Both paths converge on the same output contract:
//   - 1200×1200 PNG
//   - Product centered, longest side ≈70% of the canvas
//   - Uniform backdrop (#D7D7D7 default, or #A0A0A0 for very bright
//     products on the lifestyle path so they don't melt into the sweep)
//
// Final guardrail: a contrast check on the result. If the product can
// no longer be told apart from the backdrop (e.g. white globe on
// light-grey because brightness adaptation didn't kick in, or the
// segmenter ate too much of a transparent shade), we discard the
// preprocessed buffer and return the ORIGINAL reference unchanged.
// Better an honest dirty-bg ref than a unicolour blob.

import { execFile } from "child_process";
import { promisify } from "util";
import os from "os";
import fs from "fs/promises";
import path from "path";
import { fileURLToPath } from "url";
import sharp from "sharp";

const execFileAsync = promisify(execFile);

const DEFAULT_BACKDROP_HEX = "#D7D7D7";
// When the foreground product is mostly bright (avg luminance > this
// threshold), the default light-grey backdrop fades into the lamp
// silhouette and the AI loses contrast cues. Switch to a darker grey
// (#A0A0A0) so bright/white lamps stay clearly defined against it.
const BRIGHT_PRODUCT_LUMINANCE_THRESHOLD = 200;
const DARK_BACKDROP_HEX = "#A0A0A0";
const CANVAS_SIZE = 1200;
// Foreground occupies 70% of the longest canvas dimension so the
// product always lands at a consistent, predictable scale regardless
// of the source aspect ratio.
const FOREGROUND_FRACTION = 0.7;

// Classification: count what fraction of pixels in the outer 10% of
// the frame fall within `tolerance` Euclidean distance of the border
// average color. ≥60% → "studio" (uniform backdrop), otherwise
// "lifestyle".
const BORDER_BAND_FRACTION = 0.1;
const BORDER_UNIFORMITY_THRESHOLD = 0.6;
const BORDER_COLOR_TOLERANCE = 30;

// Studio color-key: pixels within this distance of the border color
// AND connected to the border are treated as backdrop and replaced
// with the canonical sweep. Slightly looser than the classification
// tolerance so soft bg gradients still get caught.
const COLOR_KEY_TOLERANCE = 38;

// Quality guardrail: if the product (center 30%) and backdrop
// (outer 5% ring) average colors differ by less than this Euclidean
// distance after preprocessing, the result is unusable and we fall
// back to the original reference.
const MIN_PRODUCT_BACKDROP_CONTRAST = 30;

// Convert a #RRGGBB hex string to {r,g,b} for Sharp's flatten / fills.
function hexToRgb(hex) {
  const m = /^#([0-9a-f]{6})$/i.exec(hex);
  if (!m) return { r: 233, g: 233, b: 233 };
  const n = parseInt(m[1], 16);
  return { r: (n >> 16) & 0xff, g: (n >> 8) & 0xff, b: n & 0xff };
}

// Per-process cache: a single key is one in-flight or completed
// isolation Promise. Concurrent callers asking for the same path
// share the work instead of racing.
const cache = new Map();

// Average perceived luminance (Rec. 709) of opaque pixels in a
// transparent PNG buffer. Returns 0 if the image has no opaque pixels.
async function measureForegroundLuminance(transparentBuf) {
  const { data, info } = await sharp(transparentBuf)
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const total = info.width * info.height;
  let sum = 0;
  let count = 0;
  for (let i = 0; i < total; i++) {
    const a = data[i * 4 + 3];
    if (a < 200) continue;
    const r = data[i * 4];
    const g = data[i * 4 + 1];
    const b = data[i * 4 + 2];
    sum += 0.2126 * r + 0.7152 * g + 0.0722 * b;
    count += 1;
  }
  return count > 0 ? sum / count : 0;
}

// Detect the largest connected component of bright opaque pixels in a
// transparent PNG buffer. Used so callers can persist a bulb bbox
// sidecar without re-running detection downstream. Returns null when
// no significant bright region is found.
async function detectBulbInTransparent(transparentBuf, opts = {}) {
  const brightnessMin = opts.brightnessMin ?? 220;
  const minSize = opts.minSize ?? 500;

  const { data, info } = await sharp(transparentBuf)
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const { width, height } = info;
  const total = width * height;

  const mask = new Uint8Array(total);
  for (let i = 0; i < total; i++) {
    const a = data[i * 4 + 3];
    if (a < 200) continue;
    const r = data[i * 4];
    const g = data[i * 4 + 1];
    const b = data[i * 4 + 2];
    if (r > brightnessMin && g > brightnessMin && b > brightnessMin) {
      mask[i] = 1;
    }
  }

  const visited = new Uint8Array(total);
  let bestSize = 0;
  let bestBbox = null;
  for (let seed = 0; seed < total; seed++) {
    if (mask[seed] !== 1 || visited[seed]) continue;
    const stack = [seed];
    let size = 0;
    let minX = width, minY = height, maxX = 0, maxY = 0;
    while (stack.length > 0) {
      const idx = stack.pop();
      if (visited[idx] || mask[idx] !== 1) continue;
      visited[idx] = 1;
      size += 1;
      const x = idx % width;
      const y = (idx / width) | 0;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
      if (x > 0) stack.push(idx - 1);
      if (x < width - 1) stack.push(idx + 1);
      if (y > 0) stack.push(idx - width);
      if (y < height - 1) stack.push(idx + width);
    }
    if (size > bestSize) {
      bestSize = size;
      bestBbox = { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1, pixelCount: size };
    }
  }
  if (!bestBbox || bestSize < minSize) return null;
  return bestBbox;
}

// Sample the outer BORDER_BAND_FRACTION of the frame, compute the
// average color, then count what fraction of those border pixels lie
// within BORDER_COLOR_TOLERANCE of that average. Pure outer-ring
// sample — interior is ignored entirely so a busy product doesn't
// pollute the backdrop estimate.
async function classifyReference(pngBuf) {
  const { data, info } = await sharp(pngBuf)
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const { width, height } = info;
  const bandW = Math.max(1, Math.round(width * BORDER_BAND_FRACTION));
  const bandH = Math.max(1, Math.round(height * BORDER_BAND_FRACTION));

  let sumR = 0, sumG = 0, sumB = 0;
  let total = 0;
  const samples = [];

  for (let y = 0; y < height; y++) {
    const inVerticalBand = y < bandH || y >= height - bandH;
    for (let x = 0; x < width; x++) {
      const inHorizontalBand = x < bandW || x >= width - bandW;
      if (!inVerticalBand && !inHorizontalBand) continue;
      const idx = (y * width + x) * 3;
      const r = data[idx];
      const g = data[idx + 1];
      const b = data[idx + 2];
      sumR += r; sumG += g; sumB += b;
      total += 1;
      // Subsample to keep the second pass cheap on large images.
      if ((x + y) % 4 === 0) samples.push([r, g, b]);
    }
  }

  if (total === 0) {
    return { type: "lifestyle", uniformity: 0, borderColor: { r: 233, g: 233, b: 233 } };
  }

  const avgR = sumR / total;
  const avgG = sumG / total;
  const avgB = sumB / total;

  let matching = 0;
  for (const [r, g, b] of samples) {
    const dr = r - avgR, dg = g - avgG, db = b - avgB;
    const dist = Math.sqrt(dr * dr + dg * dg + db * db);
    if (dist <= BORDER_COLOR_TOLERANCE) matching += 1;
  }
  const uniformity = matching / samples.length;
  const type = uniformity >= BORDER_UNIFORMITY_THRESHOLD ? "studio" : "lifestyle";
  return {
    type,
    uniformity,
    borderColor: { r: Math.round(avgR), g: Math.round(avgG), b: Math.round(avgB) },
  };
}

// Studio path: flood-fill from every border pixel that is within
// COLOR_KEY_TOLERANCE of the border average color. The fill marks
// pixels as "backdrop" — anything reachable from the frame edge that
// is similarly coloured. Internal product whites/lights are not
// border-connected so they survive untouched. Output is the same
// dimensions as input, in PNGA, with backdrop pixels replaced by
// transparent (so the downstream centering step can place the
// product on a clean #D7D7D7 canvas).
async function colorKeyBackdrop(pngBuf, borderColor) {
  const { data, info } = await sharp(pngBuf)
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const { width, height } = info;
  const total = width * height;

  const isBg = new Uint8Array(total);
  const tolSq = COLOR_KEY_TOLERANCE * COLOR_KEY_TOLERANCE;

  function withinTol(idx) {
    const r = data[idx * 3];
    const g = data[idx * 3 + 1];
    const b = data[idx * 3 + 2];
    const dr = r - borderColor.r;
    const dg = g - borderColor.g;
    const db = b - borderColor.b;
    return dr * dr + dg * dg + db * db <= tolSq;
  }

  const stack = [];
  // Seed: every border-touching pixel that matches the border color.
  for (let x = 0; x < width; x++) {
    if (withinTol(x)) { isBg[x] = 1; stack.push(x); }
    const bottom = (height - 1) * width + x;
    if (withinTol(bottom)) { isBg[bottom] = 1; stack.push(bottom); }
  }
  for (let y = 0; y < height; y++) {
    const left = y * width;
    const right = y * width + (width - 1);
    if (withinTol(left)) { isBg[left] = 1; stack.push(left); }
    if (withinTol(right)) { isBg[right] = 1; stack.push(right); }
  }

  while (stack.length > 0) {
    const idx = stack.pop();
    const x = idx % width;
    const y = (idx / width) | 0;
    if (x > 0) {
      const n = idx - 1;
      if (!isBg[n] && withinTol(n)) { isBg[n] = 1; stack.push(n); }
    }
    if (x < width - 1) {
      const n = idx + 1;
      if (!isBg[n] && withinTol(n)) { isBg[n] = 1; stack.push(n); }
    }
    if (y > 0) {
      const n = idx - width;
      if (!isBg[n] && withinTol(n)) { isBg[n] = 1; stack.push(n); }
    }
    if (y < height - 1) {
      const n = idx + width;
      if (!isBg[n] && withinTol(n)) { isBg[n] = 1; stack.push(n); }
    }
  }

  // Build RGBA buffer: backdrop pixels go transparent, product pixels
  // keep their original color.
  const out = Buffer.alloc(total * 4);
  for (let i = 0; i < total; i++) {
    if (isBg[i]) {
      out[i * 4 + 3] = 0;
    } else {
      out[i * 4] = data[i * 3];
      out[i * 4 + 1] = data[i * 3 + 1];
      out[i * 4 + 2] = data[i * 3 + 2];
      out[i * 4 + 3] = 255;
    }
  }

  return sharp(out, { raw: { width, height, channels: 4 } }).png().toBuffer();
}

// Trim transparent border, resize so the longest side hits 70% of
// CANVAS_SIZE, then composite onto a flat backdrop of `backdropHex`.
// Shared output stage between studio and lifestyle paths.
//
// Centering is computed explicitly via integer left/top offsets rather
// than `gravity: "center"`. Sharp's gravity centering rounds in a way
// that can land the product 1-2px off-axis with odd dimensions; for
// the studio path that residual offset stacks with the trim's own
// edge tolerance and produces visibly off-centre lamps. Explicit
// `left = floor((C - W) / 2)` / `top = floor((C - H) / 2)` is
// pixel-deterministic.
async function centerOnCanvas(transparentForegroundBuf, backdropHex, opts = {}) {
  const trimmed = await sharp(transparentForegroundBuf).trim().toBuffer();
  const trimMeta = await sharp(trimmed).metadata();
  const longest = Math.max(trimMeta.width || 1, trimMeta.height || 1);

  const standingTypes = ["table_lamp", "desk_lamp", "floor_lamp"];
  const ceilingTypes = ["ceiling_light", "pendant_light"];
  const isStanding = standingTypes.includes(String(opts.lampType || "").toLowerCase());
  const isCeiling = ceilingTypes.includes(String(opts.lampType || "").toLowerCase());

  const currentForegroundFraction = isCeiling ? 0.55 : FOREGROUND_FRACTION;
  const targetLongest = Math.round(CANVAS_SIZE * currentForegroundFraction);
  const scale = targetLongest / longest;
  const resizedW = Math.max(1, Math.round((trimMeta.width || 1) * scale));
  const resizedH = Math.max(1, Math.round((trimMeta.height || 1) * scale));
  const resized = await sharp(trimmed).resize(resizedW, resizedH).toBuffer();

  const left = Math.floor((CANVAS_SIZE - resizedW) / 2);
  
  let top;
  if (isStanding) {
    // Ground the base of standing lamps to the bottom with a 5% margin (60px on 1200px canvas)
    const bottomMargin = Math.round(CANVAS_SIZE * 0.05);
    top = CANVAS_SIZE - resizedH - bottomMargin;
    if (top < 0) top = 0;
  } else if (isCeiling) {
    // Mount the canopy of ceiling lights with an 8% top margin to show natural ceiling space
    top = Math.round(CANVAS_SIZE * 0.08);
  } else {
    // Center vertically for wall / other fixtures
    top = Math.floor((CANVAS_SIZE - resizedH) / 2);
  }

  const transparentCanvas = await sharp({
    create: {
      width: CANVAS_SIZE,
      height: CANVAS_SIZE,
      channels: 4,
      background: { r: 0, g: 0, b: 0, alpha: 0 },
    },
  })
    .composite([{ input: resized, left, top }])
    .png()
    .toBuffer();

  const { r, g, b } = hexToRgb(backdropHex);
  const composed = await sharp({
    create: {
      width: CANVAS_SIZE,
      height: CANVAS_SIZE,
      channels: 3,
      background: { r, g, b },
    },
  })
    .composite([{ input: resized, left, top }])
    .png()
    .toBuffer();

  return { composed, transparentCanvas, resizedW, resizedH };
}

// Studio preprocessing: assume the source already has a uniform
// backdrop, so we color-key it (no ML) then re-center on the canonical
// sweep. Bulb bbox is NOT computed here — the studio path doesn't go
// through luminance analysis, and the AI gets a clean enough ref that
// the postprocessor's own in-output detection is good enough.
async function preprocessStudio(pngBuf, classification, opts = {}) {
  const transparentFg = await colorKeyBackdrop(pngBuf, classification.borderColor);
  const { composed, transparentCanvas } = await centerOnCanvas(transparentFg, DEFAULT_BACKDROP_HEX, opts);
  composed.bulbBbox = null;
  composed.preprocessPath = "studio";
  composed.transparentBuf = transparentCanvas;
  return composed;
}

// Lifestyle preprocessing: physically segment product from environment
// via @imgly/background-removal-node, then center on a backdrop chosen
// for contrast (dark grey for bright products, default grey otherwise).
// Computes bulb bbox so the postprocessor can use it as a sidecar.
async function preprocessLifestyle(pngBuf, opts) {
  const baseBackdropHex = opts.backdropHex || DEFAULT_BACKDROP_HEX;

  // Run background removal in a separate worker process to avoid Windows DLL conflicts with sharp.
  const tempIn = path.join(os.tmpdir(), `bg-in-${Date.now()}-${Math.random().toString(36).substring(2)}.png`);
  const tempOut = path.join(os.tmpdir(), `bg-out-${Date.now()}-${Math.random().toString(36).substring(2)}.png`);
  
  let fgBuf;
  try {
    await fs.writeFile(tempIn, pngBuf);
    
    const workerPath = path.join(path.dirname(fileURLToPath(import.meta.url)), "bg-remover-worker.js");
    
    console.log(`[ai-lister:isolator] Running background removal worker with 25s timeout...`);
    const workerEnv = { ...process.env };
    delete workerEnv.NODE_OPTIONS;
    
    await execFileAsync("node", [workerPath, tempIn, tempOut], { 
      timeout: 25000,
      env: workerEnv 
    });
    fgBuf = await fs.readFile(tempOut);
  } catch (err) {
    const isTimeout = err.killed || err.code === "ETIMEDOUT";
    console.warn(
      `[ai-lister:isolator] Background removal worker failed${isTimeout ? " (timed out after 25s)" : ""}: ${err.message}`
    );
    throw err; // rethrow to be caught by isolateReference fallback
  } finally {
    // Cleanup temp files safely in all cases
    await fs.unlink(tempIn).catch(() => {});
    await fs.unlink(tempOut).catch(() => {});
  }

  // Measure luminance using a temp resized buffer (needed for adaptive backdrop selection)
  const trimmed = await sharp(fgBuf).trim().toBuffer();
  const trimMeta = await sharp(trimmed).metadata();
  const longest = Math.max(trimMeta.width || 1, trimMeta.height || 1);

  const ceilingTypes = ["ceiling_light", "pendant_light"];
  const isCeiling = ceilingTypes.includes(String(opts.lampType || "").toLowerCase());
  const currentForegroundFraction = isCeiling ? 0.55 : FOREGROUND_FRACTION;

  const targetLongest = Math.round(CANVAS_SIZE * currentForegroundFraction);
  const scale = targetLongest / longest;
  const resizedWTemp = Math.max(1, Math.round((trimMeta.width || 1) * scale));
  const resizedHTemp = Math.max(1, Math.round((trimMeta.height || 1) * scale));
  const resizedTemp = await sharp(trimmed).resize(resizedWTemp, resizedHTemp).toBuffer();
  const avgLuminance = await measureForegroundLuminance(resizedTemp);

  const adaptiveBackdropHex =
    avgLuminance > BRIGHT_PRODUCT_LUMINANCE_THRESHOLD
      ? DARK_BACKDROP_HEX
      : baseBackdropHex;

  // Use centerOnCanvas helper to avoid duplicate scaling/centering math
  // and properly apply bottom alignment for standing fixtures
  const { composed, transparentCanvas, resizedW, resizedH } = await centerOnCanvas(fgBuf, adaptiveBackdropHex, opts);

  const bulbBbox = await detectBulbInTransparent(transparentCanvas).catch((e) => {
    console.warn(`[ai-lister:isolator] bulb-bbox detection failed: ${e.message}`);
    return null;
  });

  console.log(
    `[ai-lister:isolator] lifestyle: luminance=${avgLuminance.toFixed(1)} → backdrop ${adaptiveBackdropHex}, scaled to ${resizedW}×${resizedH}`,
  );

  composed.bulbBbox = bulbBbox;
  composed.preprocessPath = "lifestyle";
  composed.transparentBuf = transparentCanvas;
  return composed;
}

// Quality guardrail: compare the average color of the centre 30% of
// the frame (assumed to be product) against the average of the outer
// 5% ring (assumed to be backdrop). If their Euclidean distance is
// below MIN_PRODUCT_BACKDROP_CONTRAST, the product has effectively
// vanished into the backdrop and the ref is unusable.
async function measureContrast(buffer) {
  const { data, info } = await sharp(buffer).removeAlpha().raw().toBuffer({ resolveWithObject: true });
  const { width, height } = info;
  const cx = width / 2;
  const cy = height / 2;
  const centerHalfW = width * 0.15;
  const centerHalfH = height * 0.15;
  const ringW = Math.max(1, Math.round(width * 0.05));
  const ringH = Math.max(1, Math.round(height * 0.05));

  let cR = 0, cG = 0, cB = 0, cN = 0;
  let bR = 0, bG = 0, bB = 0, bN = 0;

  for (let y = 0; y < height; y++) {
    const inOuterY = y < ringH || y >= height - ringH;
    const inCenterY = Math.abs(y - cy) <= centerHalfH;
    for (let x = 0; x < width; x++) {
      const inOuterX = x < ringW || x >= width - ringW;
      if (inOuterY || inOuterX) {
        const idx = (y * width + x) * 3;
        bR += data[idx]; bG += data[idx + 1]; bB += data[idx + 2];
        bN += 1;
        continue;
      }
      const inCenterX = Math.abs(x - cx) <= centerHalfW;
      if (inCenterY && inCenterX) {
        const idx = (y * width + x) * 3;
        cR += data[idx]; cG += data[idx + 1]; cB += data[idx + 2];
        cN += 1;
      }
    }
  }

  if (cN === 0 || bN === 0) return Infinity;
  const aR = cR / cN, aG = cG / cN, aB = cB / cN;
  const oR = bR / bN, oG = bG / bN, oB = bB / bN;
  const dr = aR - oR, dg = aG - oG, db = aB - oB;
  return Math.sqrt(dr * dr + dg * dg + db * db);
}

/**
 * Isolate a product photo: classify the source, run the appropriate
 * preprocessing path (studio color-key OR lifestyle ML segmentation),
 * then verify the result has enough product-vs-backdrop contrast to
 * be useful. Returns a 1200×1200 PNG Buffer.
 *
 * On any failure (ONNX load error, malformed image, low contrast,
 * transparent-glass edge cases the model can't segment), returns the
 * ORIGINAL buffer unchanged + a console warning. The pipeline keeps
 * running with the un-isolated reference rather than failing the
 * whole image step.
 */
export async function isolateReference(refBuffer, opts = {}) {
  const cacheKey = opts.cacheKey;
  if (cacheKey && cache.has(cacheKey)) return cache.get(cacheKey);

  const work = (async () => {
    try {
      // Normalise any source format (jpeg/webp/etc.) to PNG up-front
      // so every downstream stage sees one input type.
      const pngBuf = await sharp(refBuffer).png().toBuffer();

      const classification = await classifyReference(pngBuf);
      console.log(
        `[ai-lister:isolator] classified as ${classification.type} (border uniformity=${(classification.uniformity * 100).toFixed(1)}%)`,
      );

      // SPEED: if studioOnly flag is set and image is already a studio shot,
      // use the fast color-key path only — skip the slow ONNX ML entirely.
      // This saves 2-4 minutes per run for typical e-commerce product photos.
      if (opts.studioOnly && classification.type !== "studio") {
        console.log(`[ai-lister:isolator] studioOnly=true but classified lifestyle — skipping ML, using original`);
        return refBuffer;
      }

      let composed;
      if (classification.type === "studio") {
        composed = await preprocessStudio(pngBuf, classification, opts);
      } else {
        composed = await preprocessLifestyle(pngBuf, opts);
      }

      const contrast = await measureContrast(composed);
      if (contrast < MIN_PRODUCT_BACKDROP_CONTRAST) {
        console.warn(
          `[ai-lister:isolator] post-preprocess contrast ${contrast.toFixed(1)} below threshold ${MIN_PRODUCT_BACKDROP_CONTRAST} — falling back to original reference`,
        );
        return refBuffer;
      }

      console.log(
        `[ai-lister:isolator] preprocess OK via ${composed.preprocessPath} path, product/backdrop contrast=${contrast.toFixed(1)}`,
      );

      return composed;
    } catch (err) {
      console.warn(
        `[ai-lister:isolator] preprocessing failed (${err.message}) — falling back to original buffer`,
      );
      return refBuffer;
    }
  })();

  if (cacheKey) cache.set(cacheKey, work);
  return work;
}


/**
 * Convenience: isolate a Map<colorName, Buffer> of references in
 * parallel and return a new Map with the isolated buffers. Used by
 * pipeline.js right after downloadAllReferences.
 */
export async function isolateReferenceMap(refMap, opts = {}) {
  const out = {};
  const entries = Object.entries(refMap || {});
  await Promise.all(
    entries.map(async ([colorName, buffer]) => {
      out[colorName] = await isolateReference(buffer, {
        ...opts,
        cacheKey: `${colorName}:${buffer.length}`,
      });
    }),
  );
  return out;
}
