/**
 * image-postprocessor.js
 * ──────────────────────
 * Advanced post-processing pipeline for AI-generated product images.
 *
 * Stage 1 — BFS Flood Fill (Pass 1)
 *   Detects AI background color from corners, BFS-fills connected background
 *   pixels with exact #D7D7D7. Tolerance ±45 (tightened from ±60).
 *
 * Stage 1b — Warm Artifact Removal (Pass 2)
 *   Scans all pixels for warm-tinted near-background artifacts (amber/gold
 *   swirls from AI glow effects) that BFS missed. Replaces with #D7D7D7.
 *
 * Stage 2 — Smart Island Removal
 *   Connected component analysis. Removes tiny islands (<0.5% of largest
 *   component) as sparkle/swirl artifacts. Preserves product + glow.
 *
 * Stage 3 — Product Bounding Box Detection
 *   After background is clean #D7D7D7, detects product bounds by scanning
 *   for non-background pixels. Used by smart shadow positioning.
 *
 * Stage 4 — Smart Shadow (Product-relative)
 *   SVG radial gradient ellipse positioned relative to detected product
 *   bounding box. Shadow aligns with actual product position.
 *
 * SKIPPED templates:
 *   - lifestyle: ZERO post-processing — direct save (room background preserved)
 *   - close_up: shadow skipped (macro shot), BFS still runs
 *
 * Safety fallback: if any stage fails, original AI buffer is returned unchanged.
 */

import { execFile } from "child_process";
import { promisify } from "util";
import os from "os";
import fs from "fs/promises";
import path from "path";
import { fileURLToPath } from "url";
import sharp from "sharp";

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));

// ── Constants ──────────────────────────────────────────────────────────────

const BACKGROUND_COLOR = { r: 215, g: 215, b: 215 }; // #D7D7D7
const CANVAS_SIZE = 1200;
const BG_REMOVAL_TIMEOUT_MS = 25_000; // 25s — matches reference-isolator timeout

// BFS flood-fill threshold — how far a pixel's RGB can deviate from the
// detected corner background color and still be considered "background".
// 45 handles: JPEG artifacts (±3) + normal AI variation (±15) + moderate gradients (±25).
// Tightened from 60 to avoid eating into light-colored product parts.
// Pass 2 warm sweep compensates for warm-tinted artifacts BFS misses at ±5.
const BG_FLOOD_THRESHOLD = 18;

// Second-pass neutral gray sweep: catches gradient areas BFS missed.
// Pixel qualifies if R≈G≈B (within ±12 of each other) and is in light range.
// This handles shadowy/gradient zones that BFS couldn't reach from edges.
const NEUTRAL_GRAY_MAX_DEVIATION = 18; // |R-G|, |G-B| — wider to catch warm-tinted glow areas
const NEUTRAL_GRAY_MIN = 100;          // catches dark gradient shadows too
const NEUTRAL_GRAY_MAX = 242;          // near-white, replace with #D7D7D7

// Templates that receive BFS post-processing (lifestyle is intentionally excluded)
const STUDIO_TEMPLATES = new Set(["hero_on", "hero_off", "close_up"]);

// ── Pass 2: Warm Artifact Removal ──────────────────────────────────────────
//
// After BFS Pass 1, amber/gold swirl artifacts from AI glow effects may
// survive. IMPORTANT: this sweep must NOT remove lamp globes or shades
// which are naturally cream/warm-toned. Thresholds are deliberately tight:
//   (a) Brightness > 220 — only very bright near-white areas (not cream globes)
//   (b) Warmth bias R-B > 50 — only strongly orange/amber (not cream/ivory)
//   (c) Saturation < 35 — nearly achromatic only (not a product with color)
//   (d) Must be very close to background gray (within 55 of each channel)
// All four conditions must be true to avoid destroying lamp globes.
//
// For pendant/ceiling lamps: disable entirely — the globe IS the product.

function removeWarmArtifacts(pixels, width, height, channels, skipWarmSweep = false) {
  if (skipWarmSweep) return 0;
  const BG_R = BACKGROUND_COLOR.r;
  const BG_G = BACKGROUND_COLOR.g;
  const BG_B = BACKGROUND_COLOR.b;
  let replaced = 0;

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * channels;
      const r = pixels[i];
      const g = pixels[i + 1];
      const b = pixels[i + 2];

      // Must be very bright (near-white AI swirl artifact)
      const brightness = (r + g + b) / 3;
      if (brightness <= 220) continue;

      // Must be close to background gray on all channels
      if (Math.abs(r - BG_R) > 55 || Math.abs(g - BG_G) > 55 || Math.abs(b - BG_B) > 55) continue;

      // Must be strongly warm/amber (not ivory/cream lamp globe)
      const warmthBias = r - b;
      if (warmthBias <= 50) continue;


      // Must be nearly achromatic (not a colored product part)
      const saturation = Math.max(r, g, b) - Math.min(r, g, b);
      if (saturation >= 35) continue;

      pixels[i]     = BG_R;
      pixels[i + 1] = BG_G;
      pixels[i + 2] = BG_B;
      replaced++;
    }
  }

  return replaced;
}

// ── ML Background Removal ──────────────────────────────────────────────────

async function enforceExactBackground(imgBuf, doSecondPass = true, lampType = '') {
  const tempIn = path.join(os.tmpdir(), `bg-post-in-${Date.now()}-${Math.random().toString(36).substring(2)}.png`);
  const tempOut = path.join(os.tmpdir(), `bg-post-out-${Date.now()}-${Math.random().toString(36).substring(2)}.png`);
  
  let fgBuf;
  try {
    const pngBuf = await sharp(imgBuf).resize(CANVAS_SIZE, CANVAS_SIZE, { fit: "cover" }).png().toBuffer();
    await fs.writeFile(tempIn, pngBuf);
    
    const realWorkerPath = path.join(__dirname, "bg-remover-worker.js");
    
    console.log(`[postprocessor] Running ML background cleaner to preserve light colors...`);
    await execFileAsync("node", [realWorkerPath, tempIn, tempOut], { timeout: BG_REMOVAL_TIMEOUT_MS });
    fgBuf = await fs.readFile(tempOut);
  } catch (err) {
    console.warn(`[postprocessor] ML background cleaner failed: ${err.message}. Falling back to original image.`);
    return { buffer: await sharp(imgBuf).resize(CANVAS_SIZE, CANVAS_SIZE).png().toBuffer(), productBbox: null };
  } finally {
    await fs.unlink(tempIn).catch(() => {});
    await fs.unlink(tempOut).catch(() => {});
  }

  // Detect bounding box on the transparent foreground
  const { data, info } = await sharp(fgBuf)
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });

  const { width, height } = info;
  let minX = width, minY = height, maxX = 0, maxY = 0;
  
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const alpha = data[(y * width + x) * 4 + 3];
      if (alpha > 50) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }

  // Composite over exact #D7D7D7 background
  const finalBuffer = await sharp({
    create: {
      width: CANVAS_SIZE,
      height: CANVAS_SIZE,
      channels: 4,
      background: { r: BACKGROUND_COLOR.r, g: BACKGROUND_COLOR.g, b: BACKGROUND_COLOR.b, alpha: 1 }
    }
  })
  .composite([{ input: fgBuf }])
  .png()
  .toBuffer();

  const productBbox = minX <= maxX ? {
    x: minX,
    y: minY,
    width: maxX - minX + 1,
    height: maxY - minY + 1,
    centerX: minX + (maxX - minX) / 2,
    bottomY: maxY,
    productWidth: maxX - minX + 1,
    productHeight: maxY - minY + 1
  } : null;

  if (productBbox) {
    console.log(`[postprocessor] ML background cleaner finished. Product bbox: ${productBbox.width}x${productBbox.height}`);
  }

  return { buffer: finalBuffer, productBbox };
}

// ── Product Bounding Box Detection ─────────────────────────────────────────
//
// Runs AFTER BFS (background is clean #D7D7D7). Scans all pixels to find
// the bounding box of non-background content. Used for smart shadow placement.
//
// Exported so image-generator.js can also use it for close-up cropping.

export async function detectProductBoundingBox(imageBuffer) {
  try {
    const { data, info } = await sharp(imageBuffer)
      .raw()
      .toBuffer({ resolveWithObject: true });

    const { width, height, channels } = info;
    const BG_R = BACKGROUND_COLOR.r;
    const BG_G = BACKGROUND_COLOR.g;
    const BG_B = BACKGROUND_COLOR.b;
    const TOLERANCE = 20; // tight — background is now clean

    let minX = width, maxX = 0, minY = height, maxY = 0;
    let productPixelCount = 0;

    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const idx = (y * width + x) * channels;
        const r = data[idx], g = data[idx + 1], b = data[idx + 2];

        const isBackground =
          Math.abs(r - BG_R) < TOLERANCE &&
          Math.abs(g - BG_G) < TOLERANCE &&
          Math.abs(b - BG_B) < TOLERANCE;

        if (!isBackground) {
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
          productPixelCount++;
        }
      }
    }

    // Safety: if detection failed, return center estimates
    if (productPixelCount < 100) {
      console.warn(`[postprocessor] Product bbox detection failed (only ${productPixelCount} non-bg pixels) — using center estimates`);
      return {
        minX: Math.round(width * 0.25), maxX: Math.round(width * 0.75),
        minY: Math.round(height * 0.10), maxY: Math.round(height * 0.90),
        centerX: Math.round(width * 0.50), bottomY: Math.round(height * 0.88),
        productWidth: Math.round(width * 0.50), productHeight: Math.round(height * 0.80)
      };
    }

    return {
      minX, maxX, minY, maxY,
      centerX: Math.round((minX + maxX) / 2),
      bottomY: maxY,
      productWidth: maxX - minX,
      productHeight: maxY - minY
    };
  } catch (err) {
    console.warn(`[postprocessor] detectProductBoundingBox failed: ${err.message} — using center estimates`);
    return {
      minX: 300, maxX: 900, minY: 120, maxY: 1080,
      centerX: 600, bottomY: 1080,
      productWidth: 600, productHeight: 960
    };
  }
}


// ── Smart Shadow — Product-relative positioning ─────────────────────────────
//
// Shadow is an SVG radial-gradient ellipse positioned RELATIVE to the detected
// product bounding box. This ensures shadow aligns with where the product
// actually sits, not a hardcoded canvas position.
//
// Shadow profiles define position relative to product:
//   yOffsetFromBottom — fraction of product height to offset shadow center
//                       from product bottom. Positive = below product.
//   widthMultiplier   — shadow width as fraction of product width
//   heightPct         — shadow height as fraction of canvas size
//   blur              — Gaussian blur stdDeviation for SVG filter
//   opacity           — shadow darkness (0.0–1.0)

function getShadowProfile(lampType) {
  const lt = (lampType || '').toLowerCase();

  const shadowProfiles = {
    wall_light:    { yOffsetFromBottom: -0.40, widthMultiplier: 0.85, heightPct: 0.25, blur: 50, opacity: 0.20 },
    ceiling_light: { yOffsetFromBottom: -0.85, widthMultiplier: 0.50, heightPct: 0.06, blur: 22, opacity: 0.13 },
    pendant_light: { yOffsetFromBottom: -0.90, widthMultiplier: 0.30, heightPct: 0.05, blur: 18, opacity: 0.09 },
    floor_lamp:    { yOffsetFromBottom:  0.01, widthMultiplier: 0.45, heightPct: 0.03, blur: 32, opacity: 0.12 },
    table_lamp:    { yOffsetFromBottom:  0.01, widthMultiplier: 0.55, heightPct: 0.04, blur: 30, opacity: 0.11 },
    desk_lamp:     { yOffsetFromBottom:  0.01, widthMultiplier: 0.50, heightPct: 0.04, blur: 30, opacity: 0.11 },
  };

  // Match by substring to handle variations like "wall_light" or "wall sconce"
  if (lt.includes('wall') || lt.includes('sconce')) return shadowProfiles.wall_light;
  if (lt.includes('ceiling')) return shadowProfiles.ceiling_light;
  if (lt.includes('pendant')) return shadowProfiles.pendant_light;
  if (lt.includes('floor')) return shadowProfiles.floor_lamp;
  if (lt.includes('desk')) return shadowProfiles.desk_lamp;
  return shadowProfiles.table_lamp; // default
}

async function applySmartShadow(imageBuffer, lampType) {
  try {
    const lt = (lampType || '').toLowerCase();
    const isWallOrCeiling = lt.includes('wall') || lt.includes('sconce') || lt.includes('ceiling');

    if (isWallOrCeiling) {
      // ── TRUE-SHAPE SHADOW FOR WALL LIGHTS ──
      // Wall lights cast their own silhouette shape against the wall they are mounted on.
      const { data, info } = await sharp(imageBuffer).raw().toBuffer({ resolveWithObject: true });
      const { width, height, channels } = info;
      const bgR = BACKGROUND_COLOR.r, bgG = BACKGROUND_COLOR.g, bgB = BACKGROUND_COLOR.b;
      const tolerance = 5;

      const productMask = Buffer.alloc(width * height * 4);
      const shadowMask = Buffer.alloc(width * height * 4);
      
      let hasProduct = false;
      for (let i = 0; i < width * height; i++) {
        const idx = i * channels;
        const r = data[idx], g = data[idx+1], b = data[idx+2];
        const isBg = Math.abs(r-bgR) < tolerance && Math.abs(g-bgG) < tolerance && Math.abs(b-bgB) < tolerance;
        const outIdx = i * 4;
        if (!isBg) {
          productMask[outIdx] = r; productMask[outIdx+1] = g; productMask[outIdx+2] = b; productMask[outIdx+3] = 255;
          shadowMask[outIdx] = 0; shadowMask[outIdx+1] = 0; shadowMask[outIdx+2] = 0; shadowMask[outIdx+3] = 45; // Shadow opacity
          hasProduct = true;
        } else {
          productMask[outIdx+3] = 0; shadowMask[outIdx+3] = 0;
        }
      }

      if (!hasProduct) return imageBuffer;

      const bg = await sharp({ create: { width, height, channels: 3, background: BACKGROUND_COLOR } }).png().toBuffer();
      const blurredShadow = await sharp(shadowMask, { raw: { width, height, channels: 4 } }).blur(25).png().toBuffer();
      const productTrans = await sharp(productMask, { raw: { width, height, channels: 4 } }).png().toBuffer();

      // Offset the shadow slightly down and right for realistic wall lighting
      const result = await sharp(bg)
        .composite([
          { input: blurredShadow, left: 20, top: 25, blend: 'over' },
          { input: productTrans, left: 0, top: 0, blend: 'over' }
        ])
        .png()
        .toBuffer();

      console.log(`[postprocessor] Applied true-shape realistic shadow for ${lampType}`);
      return result;

    } else {
      // ── ELLIPSE FLOOR SHADOW FOR STANDING LAMPS ──
      const bbox = await detectProductBoundingBox(imageBuffer);
      const imageSize = CANVAS_SIZE;
      const profile = getShadowProfile(lampType);

      const shadowCenterX = Math.round(bbox.centerX);
      const shadowCenterY = Math.round(bbox.bottomY + (bbox.productHeight * profile.yOffsetFromBottom));
      const shadowWidth   = Math.round(bbox.productWidth * profile.widthMultiplier);
      const shadowHeight  = Math.round(imageSize * profile.heightPct);

      const clampedX = Math.max(shadowWidth / 2, Math.min(imageSize - shadowWidth / 2, shadowCenterX));
      const clampedY = Math.max(shadowHeight / 2, Math.min(imageSize - shadowHeight / 2, shadowCenterY));

      console.log(`[postprocessor] Smart shadow: product center=(${bbox.centerX},${bbox.bottomY}), ellipse at (${Math.round(clampedX)},${Math.round(clampedY)}) ${shadowWidth}×${shadowHeight}`);

      const shadowSvg = Buffer.from(`
        <svg width="${imageSize}" height="${imageSize}" xmlns="http://www.w3.org/2000/svg">
          <defs>
            <filter id="blur">
              <feGaussianBlur stdDeviation="${profile.blur}" />
            </filter>
            <radialGradient id="shadow" cx="50%" cy="50%" r="50%">
              <stop offset="0%" stop-color="#000000" stop-opacity="${profile.opacity}" />
              <stop offset="100%" stop-color="#000000" stop-opacity="0" />
            </radialGradient>
          </defs>
          <ellipse 
            cx="${Math.round(clampedX)}" cy="${Math.round(clampedY)}" 
            rx="${Math.round(shadowWidth / 2)}" ry="${Math.round(shadowHeight / 2)}"
            fill="url(#shadow)"
            filter="url(#blur)"
          />
        </svg>
      `);

      const result = await sharp(imageBuffer)
        .composite([{ input: shadowSvg, blend: 'multiply', gravity: 'northwest', left: 0, top: 0 }])
        .png()
        .toBuffer();

      return result;
    }
  } catch (err) {
    console.warn(`[postprocessor] Smart shadow failed: ${err.message} — returning image without shadow`);
    return imageBuffer;
  }
}


// ── Main Export ─────────────────────────────────────────────────────────────

/**
 * postProcessGeneratedImage
 * ─────────────────────────
 * Entry point called after AI image generation for studio-style templates.
 *
 * @param {Buffer} aiImageBuffer  - Raw buffer from AI (JPEG or PNG)
 * @param {string} templateKey    - "hero_on" | "hero_off" | "close_up" | "lifestyle"
 * @param {string} lampType       - e.g. "wall_light", "table_lamp", "ceiling_light"
 * @returns {Promise<{buffer: Buffer, productBbox: Object|null}>} - Final buffer + product bounding box
 */
export async function postProcessGeneratedImage(aiImageBuffer, templateKey, lampType) {
  // Lifestyle images are NEVER touched — they have real room scenes.
  // ZERO post-processing: no BFS, no shadow, no warm sweep. Direct pass-through.
  if (!STUDIO_TEMPLATES.has(templateKey)) {
    console.log(`[postprocessor] Skipping ${templateKey} (lifestyle — ZERO post-processing)`);
    return { buffer: aiImageBuffer, productBbox: null };
  }

  console.log(`[postprocessor] Starting post-processing for ${templateKey} (lamp: ${lampType})`);
  const t0 = Date.now();

  try {
    // Stage 1: BFS background (Pass 1) + Warm Sweep (Pass 2) + Smart Island Removal
    console.log(`[postprocessor] Stage 1: BFS background + warm sweep + island removal...`);
    const { buffer: bgEnforced, productBbox } = await enforceExactBackground(aiImageBuffer, true, lampType);
    
    if (productBbox) {
      console.log(`[postprocessor] Product detected at (${productBbox.x},${productBbox.y}) size ${productBbox.width}×${productBbox.height}`);
    }

    // ── Stage 2: Add smart shadow (hero_on / hero_off only) ──
    // close_up: product fills entire frame — no contact shadow visible.
    let outputBuf;
    if (templateKey === "close_up") {
      console.log(`[postprocessor] close_up: shadow SKIPPED (macro shot)`);
      outputBuf = await sharp(bgEnforced)
        .jpeg({ quality: 95, mozjpeg: true })
        .toBuffer();
    } else {
      console.log(`[postprocessor] ${templateKey}: adding smart shadow (lamp: ${lampType})`);
      const withShadow = await applySmartShadow(bgEnforced, lampType);
      outputBuf = await sharp(withShadow)
        .jpeg({ quality: 95, mozjpeg: true })
        .toBuffer();
    }

    console.log(`[postprocessor] ✅ Done for ${templateKey} — ${Date.now() - t0}ms`);
    return { buffer: outputBuf, productBbox };


  } catch (err) {
    // Non-fatal fallback: return original AI image unchanged
    console.warn(`[postprocessor] ⚠️ Failed for ${templateKey} (${err.message}) — returning original image`);
    return { buffer: aiImageBuffer, productBbox: null };
  }
}
