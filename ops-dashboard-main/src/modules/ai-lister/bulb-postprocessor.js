// Deterministic bulb post-processing for hero_off images.
//
// After hours of prompt iteration, the conclusion: gpt-image-2 (and
// peers) cannot reliably render frosted glass without producing
// stochastic blobs, rings, swirls, or asymmetric highlights. The
// problem is fundamental — "frosted glass" maps to a probabilistic
// rendering of subsurface scattering, which the model approximates
// differently each call.
//
// This module ends the bulb-blob fight permanently by replacing the
// AI-rendered bulb with a programmatic matte-translucent sphere that
// looks the same EVERY time. The AI still renders the shade, canopy,
// composition, and lighting (which it does well); we only post-
// process the bulb.
//
// Detection: find the largest connected component of bright pixels
// (R, G, B all above a threshold) in the AI output. Frosted-white
// bulbs are by far the brightest region in a black-shade ceiling
// fixture, so this is reliable for that product class.
//
// Rendering: SVG with a vertical linear gradient (top: #f5f5f5,
// bottom: #d8d8d8) inside a circular path, soft anti-aliased edge.
// Matte. Uniform. No "scattering," no refraction artifacts.
//
// Composite: Sharp pastes the rendered sphere over the detected bbox
// in the AI output, then optionally feathers the edge so it blends
// into the shade's interior.

import sharp from "sharp";
import fs from "fs/promises";

// Detection thresholds. We use a high brightness floor (>=200) so
// only the bulb's BRIGHT core matches (R>200). The bulb's darker
// half on a blob render is excluded, but that's OK — we expand the
// detected bbox by EXPANSION_FACTOR to cover the full bulb area
// after detection. Mid-gray shade-interior reflections (where bulb
// glow lights the shade's inside surface) stay below 200 → excluded.
// Backdrop (#E9E9E9 = 233) would match the brightness threshold but
// is filtered out via the chroma/range backdrop check below.
const DEFAULT_BRIGHTNESS_THRESHOLD = 200;
const DEFAULT_MIN_BULB_PIXELS = 1500;
const DEFAULT_BBOX_EXPANSION = 2.3;
const MAX_BBOX_FRACTION = 0.5; // cap sphere at half image dimension

/**
 * Read a sidecar `.bulb-bbox.json` file written by the reference-
 * isolator next to an isolated reference. Returns the bbox or null
 * if the sidecar doesn't exist or is malformed.
 */
export async function readBbpxSidecar(referencePath) {
  if (!referencePath) return null;
  try {
    const raw = await fs.readFile(`${referencePath}.bulb-bbox.json`, "utf8");
    const bbox = JSON.parse(raw);
    if (
      Number.isFinite(bbox.x) && Number.isFinite(bbox.y) &&
      Number.isFinite(bbox.width) && Number.isFinite(bbox.height)
    ) {
      return bbox;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Detect the largest connected component of bright (near-white)
 * pixels in an image. Used to locate the frosted-glass bulb.
 *
 * Returns { x, y, width, height, pixelCount } or null if nothing
 * passes the size threshold.
 */
export async function detectBulbBbox(buffer, opts = {}) {
  const threshold = opts.threshold ?? DEFAULT_BRIGHTNESS_THRESHOLD;
  const minPixels = opts.minPixels ?? DEFAULT_MIN_BULB_PIXELS;
  const excludeBorderTouching = opts.excludeBorderTouching ?? true;

  const { data, info } = await sharp(buffer)
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const { width, height } = info;
  const total = width * height;

  // Build binary mask of "lighter than dark-shade interior" pixels,
  // explicitly EXCLUDING pixels that look like the backdrop (#E9E9E9
  // = 233, low-chroma neutral grey). Without this exclusion, bulb
  // pixels at brightness >140 connect to backdrop pixels (also >140)
  // and the flood-fill produces one giant component that touches the
  // image borders → falsely excluded as "backdrop". By breaking the
  // bulb-to-backdrop chain at the mask level we keep the bulb as a
  // distinct interior component.
  const mask = new Uint8Array(total);
  for (let i = 0; i < total; i++) {
    const r = data[i * 4];
    const g = data[i * 4 + 1];
    const b = data[i * 4 + 2];
    if (r <= threshold || g <= threshold || b <= threshold) continue;
    // Backdrop check: near-grey (#E9E9E9 area) with low chroma
    const minc = r < g ? (r < b ? r : b) : (g < b ? g : b);
    const maxc = r > g ? (r > b ? r : b) : (g > b ? g : b);
    const isBackdropLike =
      minc >= 225 && maxc <= 245 && (maxc - minc) <= 10;
    if (isBackdropLike) continue;
    mask[i] = 1;
  }

  // Connected components via iterative flood fill (4-connectivity).
  // Track each component's bbox, size, and whether it touches an
  // image border. Then pick the LARGEST INTERIOR component — that's
  // the bulb. Backdrop spans all borders → always excluded.
  const visited = new Uint8Array(total);
  let bestSize = 0;
  let bestBbox = null;

  for (let seed = 0; seed < total; seed++) {
    if (mask[seed] !== 1 || visited[seed]) continue;

    const stack = [seed];
    let size = 0;
    let minX = width, minY = height, maxX = 0, maxY = 0;
    let touchesBorder = false;

    while (stack.length > 0) {
      const idx = stack.pop();
      if (visited[idx] || mask[idx] !== 1) continue;
      visited[idx] = 1;
      size += 1;

      const x = idx % width;
      const y = (idx / width) | 0;
      if (x === 0 || y === 0 || x === width - 1 || y === height - 1) {
        touchesBorder = true;
      }
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;

      if (x > 0) stack.push(idx - 1);
      if (x < width - 1) stack.push(idx + 1);
      if (y > 0) stack.push(idx - width);
      if (y < height - 1) stack.push(idx + width);
    }

    if (excludeBorderTouching && touchesBorder) continue;
    if (size > bestSize) {
      bestSize = size;
      bestBbox = {
        x: minX,
        y: minY,
        width: maxX - minX + 1,
        height: maxY - minY + 1,
        pixelCount: size,
      };
    }
  }

  if (!bestBbox || bestSize < minPixels) return null;
  return bestBbox;
}

/**
 * Expand a bbox by a factor around its center. Used to grow the
 * in-output detection (which only catches the bulb's BRIGHT core
 * at threshold >=200) so the matte-sphere replacement also covers
 * the darker half of an asymmetric blob render.
 */
function expandBbox(bbox, factor) {
  const cx = bbox.x + bbox.width / 2;
  const cy = bbox.y + bbox.height / 2;
  const w = bbox.width * factor;
  const h = bbox.height * factor;
  return {
    x: Math.round(cx - w / 2),
    y: Math.round(cy - h / 2),
    width: Math.round(w),
    height: Math.round(h),
    pixelCount: bbox.pixelCount,
  };
}

/**
 * Smallest bbox enclosing two given bboxes. Used to combine the
 * sidecar (reference) bbox with the in-output detected bbox so the
 * replacement sphere covers both regions, regardless of any drift
 * the AI introduced.
 */
function unionBbox(a, b) {
  const x = Math.min(a.x, b.x);
  const y = Math.min(a.y, b.y);
  const right = Math.max(a.x + a.width, b.x + b.width);
  const bottom = Math.max(a.y + a.height, b.y + b.height);
  return { x, y, width: right - x, height: bottom - y };
}

/**
 * Render a uniform matte-translucent sphere as a PNG buffer,
 * sized to the given dimensions. The sphere has a soft top-to-
 * bottom tonal gradient and an anti-aliased circular edge.
 */
export async function renderMatteSphere({ width, height }) {
  // Slightly inset so anti-aliased edge sits cleanly inside the bbox
  const cx = width / 2;
  const cy = height / 2;
  const rx = Math.max(1, width / 2 - 0.5);
  const ry = Math.max(1, height / 2 - 0.5);

  const svg = `
    <svg width="${width}" height="${height}" xmlns="http://www.w3.org/2000/svg">
      <defs>
        <linearGradient id="bulbGrad" x1="0%" y1="0%" x2="0%" y2="100%">
          <stop offset="0%" stop-color="#f6f6f6"/>
          <stop offset="55%" stop-color="#ececec"/>
          <stop offset="100%" stop-color="#d8d8d8"/>
        </linearGradient>
      </defs>
      <ellipse cx="${cx}" cy="${cy}" rx="${rx}" ry="${ry}" fill="url(#bulbGrad)"/>
    </svg>
  `;

  return sharp(Buffer.from(svg)).png().toBuffer();
}

/**
 * Replace the bulb in an AI-generated image with a deterministic
 * matte sphere. Detection threshold + min-size are tunable; on any
 * detection failure (no bulb, too small) the original buffer is
 * returned unchanged.
 *
 * Padding option: small expansion around the detected bbox so the
 * sphere fully covers the AI's bulb (and any blob halo around it)
 * without leaving rim artifacts visible.
 */
export async function postProcessBulb(generatedBuffer, opts = {}) {
  const padding = opts.padding ?? 4;
  const threshold = opts.threshold ?? DEFAULT_BRIGHTNESS_THRESHOLD;
  const minPixels = opts.minPixels ?? DEFAULT_MIN_BULB_PIXELS;
  const referencePath = opts.referencePath ?? null;

  // Combine evidence from two sources:
  //  - Sidecar bbox (from reference isolation): where the bulb SHOULD
  //    be in clean coordinate-space — reliable because detected on
  //    transparent-bg foreground.
  //  - In-output detection: where the AI ACTUALLY rendered the bulb
  //    — captures hallucinated size/offset (often bigger / shifted
  //    from the reference position).
  // Use the UNION so the matte-sphere replacement covers BOTH
  // regions, hiding any AI blob remnants while landing where it
  // belongs.
  // Detection strategy: we trust the in-output detected bbox for
  // position (where the AI ACTUALLY rendered the bulb, including
  // any hallucinated offset from the reference). Sidecar bbox is
  // only used as a fallback if in-output detection fails entirely.
  // Then we expand generously around the detected center + force
  // a square aspect ratio so the matte sphere renders as a circle,
  // not a tall ellipse.
  const detectedRaw = await detectBulbBbox(generatedBuffer, { threshold, minPixels });
  let bbox;
  let source;
  if (detectedRaw) {
    // Sanity checks: if the detected bulb is in an "impossible"
    // place (far off-center horizontally, in the top half of the
    // frame where the canopy is, or absurdly large), the AI
    // probably hallucinated the whole composition. Skip post-
    // processing rather than placing a sphere on top of a broken
    // render — that just makes things look worse. The operator
    // re-runs in those cases.
    const meta = await sharp(generatedBuffer).metadata();
    const imgW = meta.width;
    const imgH = meta.height;
    const bulbCx = detectedRaw.x + detectedRaw.width / 2;
    const bulbCy = detectedRaw.y + detectedRaw.height / 2;

    const horizontalOffsetFromCenter = Math.abs(bulbCx - imgW / 2) / imgW;
    const isInUpperHalf = bulbCy < imgH * 0.4;
    const tooLarge = detectedRaw.width > imgW * 0.45 || detectedRaw.height > imgH * 0.45;

    if (horizontalOffsetFromCenter > 0.18) {
      return { buffer: generatedBuffer, replaced: false, reason: `bulb too far off-center (${(horizontalOffsetFromCenter * 100).toFixed(0)}% from center) — AI likely hallucinated composition` };
    }
    if (isInUpperHalf) {
      return { buffer: generatedBuffer, replaced: false, reason: "bulb detected in upper half — AI likely hallucinated composition" };
    }
    if (tooLarge) {
      return { buffer: generatedBuffer, replaced: false, reason: "bulb detection too large — AI likely hallucinated" };
    }

    // Force square aspect: bulbs are circular, so render the sphere
    // as a circle. Use the larger of detected width/height as the
    // square side, then expand for coverage of any darker half-blob.
    const maxSide = Math.min(imgW, imgH) * MAX_BBOX_FRACTION;
    let side = Math.max(detectedRaw.width, detectedRaw.height) * DEFAULT_BBOX_EXPANSION;
    if (side > maxSide) side = maxSide;
    bbox = {
      x: Math.round(bulbCx - side / 2),
      y: Math.round(bulbCy - side / 2),
      width: Math.round(side),
      height: Math.round(side),
    };
    source = "detected";
  } else if (referencePath) {
    const sidecarBbox = await readBbpxSidecar(referencePath);
    if (sidecarBbox) {
      bbox = sidecarBbox;
      source = "sidecar-fallback";
    }
  }
  if (!bbox) {
    return { buffer: generatedBuffer, replaced: false, reason: "no bulb detected" };
  }

  const meta = await sharp(generatedBuffer).metadata();
  const imgW = meta.width;
  const imgH = meta.height;

  // Expand bbox by padding, clamped to image bounds
  const x = Math.max(0, bbox.x - padding);
  const y = Math.max(0, bbox.y - padding);
  const w = Math.min(imgW - x, bbox.width + padding * 2);
  const h = Math.min(imgH - y, bbox.height + padding * 2);

  const sphere = await renderMatteSphere({ width: w, height: h });
  const composed = await sharp(generatedBuffer)
    .composite([{ input: sphere, left: x, top: y }])
    .png()
    .toBuffer();

  return {
    buffer: composed,
    replaced: true,
    bbox: { x, y, width: w, height: h },
    pixelCount: bbox.pixelCount,
    source,
  };
}
