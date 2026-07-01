// AI Lister pipeline orchestrator. Glues scraper → reference download
// → content generation → image generation → Shopify upload, emitting
// structured events so the caller (server.js / CLI test) can stream
// live progress to the operator.
//
// Re-migrated from the post-refactor automations/lamp-listing-pipeline:
// the source dropped multi-reference fan-out + the dominant-color
// validator + the BASE_COLOR_HEX table in favour of single-reference
// per color via Shopify's variant.featured_image.id (which the new
// scraper resolves and exposes through productData.colorImageMap).
// This file mirrors that flow byte-equivalent — just adapted for
// ops-dashboard's event log + per-runId output dir.
//
// Events emitted via onEvent(event):
//   { type: 'step',     step, status: started|done|error, data?, message? }
//   { type: 'progress', step, detail|message, data? }
//   { type: 'image',    color, imageType, name, filename, path?, error? }
//   { type: 'complete', status: 'success', shopify, outputDir }
//   { type: 'error',    step, error }

import path from "node:path";
import fs from "node:fs/promises";
import sharp from "sharp";

import { scrapeProduct } from "./scraper.js";
import {
  generateContent,
  generateLampDescription,
} from "./content-generator.js";
import { generateAllImages } from "./image-generator.js";
import { uploadToShopify, LIGHT_COLOURS } from "./shopify-uploader.js";
import { writeManifest } from "./cleanup.js";
import { isolateReference } from "./reference-isolator.js";
import { validateGeneratedImage } from "./qa-validator.js";

// Force the "Light Colour" line in the specifications block to match
// the actual variant axis (Warm White / 3 Light Colours / Cold
// White). Claude often returns a paraphrased version like "Warm
// White 3000K / Dimmable / 3-Colour Changeable" which doesn't line up
// with the dropdown options on the product page. Also drops empty
// "Label:" lines (Claude sometimes emits "Dimensions: " when nothing
// was detected) to avoid a blank spec row.
function normaliseSpecifications(rawSpecs) {
  if (!rawSpecs) return rawSpecs;
  const lightColourValue = LIGHT_COLOURS.join(" / ");
  const lines = rawSpecs.split("\n").map((l) => l.trim()).filter(Boolean);
  let foundLightColour = false;
  const out = [];
  for (const line of lines) {
    const colonIdx = line.indexOf(":");
    if (colonIdx === -1) {
      out.push(line);
      continue;
    }
    const label = line.slice(0, colonIdx).trim();
    const value = line.slice(colonIdx + 1).trim();
    const labelLower = label.toLowerCase();
    if (labelLower === "light colour" || labelLower === "light color") {
      foundLightColour = true;
      out.push(`Light Colour: ${lightColourValue}`);
      continue;
    }
    if (!value) continue; // skip empty "Label:" rows
    out.push(`${label}: ${value}`);
  }
  if (!foundLightColour) {
    out.push(`Light Colour: ${lightColourValue}`);
  }
  return out.join("\n");
}

// ============================================================================
// Cost estimates — running USD figure for the dashboard widget
// ============================================================================
//
// We don't intercept the SDK responses (would mean editing the
// content-generator / image-generator modules and breaking parity
// with source). Instead the orchestrator counts the calls it makes
// and applies a fixed per-call estimate. Numbers are conservative
// averages — exact billing always lives in OpenAI / Anthropic
// dashboards. Refresh these constants when published rates move.
//
//   claude-sonnet-4-6 typical mix (extraction with full HTML, content
//   generation with cached system prompt, lamp-description small
//   call). Average over the 3 calls per run:               ~$0.05
//   gpt-image-2 medium 1024×1024 image edit:                $0.05

const CLAUDE_CALL_EST_USD = 0.05;
const OPENAI_IMAGE_EST_USD = 0.05;

// ============================================================================
// Reference image download — single-ref per color, mirrors source server.js
// ============================================================================

function normaliseUrl(raw) {
  if (!raw) return null;
  if (raw.startsWith("//")) raw = `https:${raw}`;
  if (raw.startsWith("/")) return null; // relative path — can't fetch without base
  raw = raw.replace(/\{width\}x/g, "1200x");
  return raw;
}

async function downloadReference(imageUrl, slug, outputDir) {
  const url = normaliseUrl(imageUrl);
  if (!url) {
    console.error(`[ai-lister:pipeline] cannot download — invalid URL: ${imageUrl}`);
    return null;
  }

  const maxRetries = 3;
  const retryDelay = 2000;

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    console.log(`[ai-lister:pipeline] downloading reference (${slug}) — attempt ${attempt}/${maxRetries}: ${url}`);
    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 30000);
      const imgRes = await fetch(url, {
        signal: controller.signal,
        headers: {
          "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
          "Accept": "image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8",
          "Accept-Language": "en-US,en;q=0.9",
          "Referer": new URL(url).origin + "/",
        },
      });
      clearTimeout(timeoutId);
      if (!imgRes.ok) {
        throw new Error(`HTTP ${imgRes.status}`);
      }
      const imgBuffer = Buffer.from(await imgRes.arrayBuffer());
      const ext = url.split("?")[0].split(".").pop().split("/").pop().toLowerCase() || "jpg";
      const safeExt = ["jpg", "jpeg", "png", "webp"].includes(ext) ? ext : "jpg";
      const refPath = path.join(outputDir, `reference-${slug}.${safeExt}`);
      await fs.writeFile(refPath, imgBuffer);
      return refPath;
    } catch (e) {
      console.error(`[ai-lister:pipeline] attempt ${attempt}/${maxRetries} failed for "${slug}": ${e.message}`);
      if (attempt < maxRetries) {
        await new Promise((resolve) => setTimeout(resolve, retryDelay));
      } else {
        return null;
      }
    }
  }
}

// Build colorName → local-path map. One reference per color (the new
// source pipeline's contract). Falls back to main_image_url per-color
// on failed download, then to a single __default__ entry if no color
// has a usable URL at all.
async function downloadAllReferences(productData, outputDir) {
  const referenceImageMap = {};
  const colorImageMap = productData.colorImageMap || {};

  console.log(`\n[ai-lister:pipeline] ═══════════════════════════════════════════════`);
  console.log(`[ai-lister:pipeline] REFERENCE IMAGE MAP — ${Object.keys(colorImageMap).length} entries`);
  for (const [colorName, imageUrl] of Object.entries(colorImageMap)) {
    console.log(`[ai-lister:pipeline]   "${colorName}" → ${imageUrl}`);
  }
  console.log(`[ai-lister:pipeline] ═══════════════════════════════════════════════\n`);

  // Check for duplicate URLs (different variant names pointing to the same image)
  const urlToColors = {};
  for (const [colorName, imageUrl] of Object.entries(colorImageMap)) {
    const normalizedUrl = imageUrl.replace(/\?.*$/, ""); // strip query params for comparison
    if (!urlToColors[normalizedUrl]) urlToColors[normalizedUrl] = [];
    urlToColors[normalizedUrl].push(colorName);
  }
  for (const [url, colors] of Object.entries(urlToColors)) {
    if (colors.length > 1) {
      console.warn(`[ai-lister:pipeline] ⚠️  DUPLICATE REFERENCE: variants ${colors.map(c => `"${c}"`).join(", ")} share the SAME image URL!`);
      console.warn(`[ai-lister:pipeline]     URL: ${url}`);
      console.warn(`[ai-lister:pipeline]     This means both variants will generate from the same reference — they will look identical.`);
    }
  }

  if (Object.keys(colorImageMap).length > 0) {
    for (const [colorName, imageUrl] of Object.entries(colorImageMap)) {
      const slug = colorName.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || "ref";
      const refPath = await downloadReference(imageUrl, slug, outputDir);
      if (refPath) {
        referenceImageMap[colorName] = refPath;
        console.log(`[ai-lister:pipeline] ✅ Downloaded ref for "${colorName}" → ${path.basename(refPath)}`);
      } else if (productData.main_image_url) {
        console.warn(`[ai-lister:pipeline] falling back to main_image_url for "${colorName}"`);
        const fallbackPath = await downloadReference(productData.main_image_url, `${slug}-fallback`, outputDir);
        if (fallbackPath) {
          referenceImageMap[colorName] = fallbackPath;
          console.log(`[ai-lister:pipeline] ✅ Downloaded FALLBACK ref for "${colorName}" → ${path.basename(fallbackPath)}`);
        }
      }
    }
  } else if (productData.main_image_url) {
    const refPath = await downloadReference(productData.main_image_url, "default", outputDir);
    if (refPath) referenceImageMap["__default__"] = refPath;
  } else {
    console.warn("[ai-lister:pipeline] no reference images available — images will be generated without reference");
  }

  console.log(`\n[ai-lister:pipeline] FINAL referenceImageMap:`);
  for (const [k, v] of Object.entries(referenceImageMap)) {
    console.log(`[ai-lister:pipeline]   "${k}" → ${path.basename(v)}`);
  }

  return referenceImageMap;
}

// ============================================================================
// Reference uniformity scoring — picks the best style-master candidate
// ============================================================================
//
// The image-generator iterates productData.colors in order and uses
// the FIRST color's hero_on output as the style master that anchors
// every subsequent color's composition. So the first color's
// reference photo really matters: a clean studio shot produces a
// strong style master; a busy lifestyle reference produces a weak
// one. This helper scores how studio-like a reference is by sampling
// border pixels (outer 10%) and measuring how many fall within
// tolerance of the average border color. A value of 1.0 = entirely
// uniform backdrop, ~0.0 = busy/varied. Pipeline sorts colors by
// this score so the highest-uniformity reference always leads.
async function scoreBackgroundUniformity(imagePath) {
  const { data, info } = await sharp(imagePath)
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const { width, height } = info;
  const borderW = Math.max(1, Math.round(width * 0.1));
  const borderH = Math.max(1, Math.round(height * 0.1));

  // First pass: average border RGB
  let rSum = 0, gSum = 0, bSum = 0, count = 0;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const inBorder =
        x < borderW || x >= width - borderW ||
        y < borderH || y >= height - borderH;
      if (!inBorder) continue;
      const i = (y * width + x) * 4;
      rSum += data[i]; gSum += data[i + 1]; bSum += data[i + 2];
      count += 1;
    }
  }
  if (count === 0) return 0;
  const avgR = rSum / count, avgG = gSum / count, avgB = bSum / count;

  // Second pass: count border pixels within tolerance of the average
  const TOLERANCE = 30;
  let matching = 0;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const inBorder =
        x < borderW || x >= width - borderW ||
        y < borderH || y >= height - borderH;
      if (!inBorder) continue;
      const i = (y * width + x) * 4;
      const dr = data[i] - avgR;
      const dg = data[i + 1] - avgG;
      const db = data[i + 2] - avgB;
      if (Math.sqrt(dr * dr + dg * dg + db * db) < TOLERANCE) matching += 1;
    }
  }
  return matching / count;
}

// ============================================================================
// Public entrypoint
// ============================================================================

// Did this error come from an operator-initiated cancel? Either our
// own CANCELLED sentinel, or an SDK-level AbortError when we
// abort()'d the controller mid-flight.
function isCancellation(err) {
  if (!err) return false;
  if (err.code === "CANCELLED") return true;
  if (err.name === "AbortError") return true;
  // OpenAI v4 SDK throws APIUserAbortError; Anthropic uses AbortError
  // but earlier versions throw a generic Error with this message.
  if (typeof err.message === "string" && /abort/i.test(err.message)) return true;
  return false;
}

export async function runPipeline({
  runId,
  url,
  outputDir,
  onEvent,
  skipUpload = false,
  storeSlug = "monta-living",
  shouldCancel,
  signal,
}) {
  const userEmit = typeof onEvent === "function" ? onEvent : () => {};
  const startedAt = Date.now();
  const checkCancel = () => {
    if (typeof shouldCancel === "function" && shouldCancel()) {
      const err = new Error("cancelled");
      err.code = "CANCELLED";
      throw err;
    }
    if (signal?.aborted) {
      const err = new Error("cancelled");
      err.code = "CANCELLED";
      throw err;
    }
  };

  // Running tally for the cost / duration widget. Bumped after each
  // SDK call we make through the orchestrator (Claude in scrape +
  // content steps, gpt-image-2 in image step). emitMeta() ships the
  // current state to the UI after every step transition + every
  // image event.
  let claudeCalls = 0;
  let imageCalls = 0;
  const computeCostUSD = () =>
    claudeCalls * CLAUDE_CALL_EST_USD + imageCalls * OPENAI_IMAGE_EST_USD;

  await fs.mkdir(outputDir, { recursive: true });

  // Persist every event to data/ai-lister-runs/{runId}/events.jsonl as
  // it fires. Cheap (one fs handle, append-only), invaluable for
  // post-mortem when something looks off after the fact.
  const eventsLogPath = path.join(outputDir, "events.jsonl");
  let eventsLogHandle = null;
  try {
    eventsLogHandle = await fs.open(eventsLogPath, "a");
  } catch (err) {
    console.warn(`[ai-lister:pipeline] could not open events.jsonl (${err.message})`);
  }
  const writeEventToLog = async (event) => {
    if (!eventsLogHandle) return;
    try {
      await eventsLogHandle.write(JSON.stringify({ at: new Date().toISOString(), ...event }) + "\n");
    } catch { /* swallow */ }
  };

  // Per-(color, imageType) dedup: belt-and-braces guard against any
  // double-emit from the image-generator. The legitimate code path
  // never re-fires for the same combo, but if a future regression
  // ever does, the duplicate is dropped here with a loud warn so the
  // UI tile grid stays consistent.
  const seenImageKeys = new Set();

  const emit = (event) => {
    if (event && event.type === "image" && !event.error) {
      const key = `${event.color || ""}|${event.imageType || ""}`;
      if (seenImageKeys.has(key)) {
        console.warn(`[ai-lister:pipeline] DUPLICATE image event suppressed for ${key}`);
        writeEventToLog({ type: "duplicate_dropped", originalEvent: event });
        return;
      }
      seenImageKeys.add(key);
    }
    writeEventToLog(event);
    userEmit(event);
  };

  // emitMeta — push the latest cost/duration state to the UI. Browser
  // displays the numbers and self-ticks the duration off `startedAt`.
  const emitMeta = () => {
    emit({
      type: "meta",
      startedAt,
      elapsedMs: Date.now() - startedAt,
      costUSD: computeCostUSD(),
      claudeCalls,
      imageCalls,
    });
  };

  try {
    // Initial meta so the widget renders with zeros + a known startedAt.
    emitMeta();

    // ===== STEP 1: SCRAPE ===================================================
    checkCancel();
    emit({ type: "step", step: "scrape", status: "started", message: "Scraping competitor page…" });

    let productData;
    try {
      productData = await scrapeProduct(
        url,
        (s) => emit({ type: "progress", step: "scrape", detail: s }),
        signal,
      );
      claudeCalls += 1; // scrape's Claude extraction call
      await fs.writeFile(path.join(outputDir, "extracted.json"), JSON.stringify(productData, null, 2));
    } catch (err) {
      if (!isCancellation(err)) {
        emit({ type: "error", step: "scrape", error: err.message });
      }
      throw err;
    }

    emit({ type: "progress", step: "scrape", detail: "downloading_references" });
    const referenceImageMap = await downloadAllReferences(productData, outputDir);
    emit({ type: "progress", step: "scrape", detail: "reference_images_saved" });

    // Snapshot the original (pre-isolation) reference paths so the
    // uniformity scoring below operates on the actual competitor
    // photos — after isolation every backdrop is uniform #D7D7D7,
    // which would defeat the studio-vs-busy distinction.
    const originalReferencePaths = { ...referenceImageMap };
    // Pre-isolate references via local background removal.
    // SPEED FIX: we classify each reference first. Studio shots (white/uniform
    // background) get the fast color-key path (~1s each). Only lifestyle shots
    // (product in a real-world scene) go through the slow ONNX ML model.
    // This saves 2-4 minutes per run for typical e-commerce studio refs.
    emit({ type: "progress", step: "scrape", detail: "isolating_references" });
    const isolationEntries = Object.entries(referenceImageMap);
    for (const [colorName, refPath] of isolationEntries) {
      try {
        checkCancel();
        const original = await fs.readFile(refPath);
        const isolated = await isolateReference(original, {
          cacheKey: refPath,
          studioOnly: false, // Use reliable ONNX ML for all references, fast color-key deletes white product parts
          lampType: productData.lamp_type,
        });
        // Only swap if isolation actually returned a different buffer
        // (the helper returns the original on failure as a fallback).
        if (isolated !== original) {
          const isolatedPath = refPath.replace(/(\.[a-z]+)?$/i, "-isolated.png");
          await fs.writeFile(isolatedPath, isolated);
          referenceImageMap[colorName] = isolatedPath;
          if (isolated.bulbBbox) {
            await fs.writeFile(`${isolatedPath}.bulb-bbox.json`, JSON.stringify(isolated.bulbBbox));
          }
          if (isolated.transparentBuf) {
            const transparentPath = refPath.replace(/(\.[a-z]+)?$/i, "-transparent.png");
            await fs.writeFile(transparentPath, isolated.transparentBuf);
          }
          console.log(`[ai-lister:pipeline] isolated ${colorName} → ${path.basename(isolatedPath)}`);
        } else {
          console.warn(`[ai-lister:pipeline] isolation skipped for ${colorName} — using original`);
        }
      } catch (err) {
        console.warn(`[ai-lister:pipeline] isolation error for ${colorName}: ${err.message} — using original`);
      }
    }
    emit({ type: "progress", step: "scrape", detail: "references_isolated" });


    // Override productData.colors to only contain image-eligible
    // options with generateAiImages=true, preserving Claude-extracted
    // hex codes per color. Mirrors source server.js exactly.
    const claudeHexLookup = {};
    for (const c of (productData.colors || [])) {
      if (c.hex) claudeHexLookup[(c.name || "").toLowerCase()] = c.hex;
    }
    const eligibleOptions = [];
    const vStruct = productData.variants || { primary: null, secondary: [] };
    if (vStruct.primary && vStruct.primary.imageEligible) {
      for (const o of vStruct.primary.options) if (o.generateAiImages) eligibleOptions.push(o);
    }
    for (const dim of vStruct.secondary) {
      if (dim.imageEligible) {
        for (const o of dim.options) if (o.generateAiImages) eligibleOptions.push(o);
      }
    }
    if (eligibleOptions.length > 0) {
      productData.colors = eligibleOptions.map((o) => {
        const originalKey = (o.originalValue || "").toLowerCase();
        const normalizedKey = (o.value || "").toLowerCase();
        // `name` stays on the normalised value — it's the key for
        // referenceImageMap, results[colorName], and the Shopify
        // upload chain. `originalValue` carries the un-normalised
        // string ("Light Brown" vs the bare "Brown" name) so the
        // image-generator can use it in the COLOR_PRESERVATION
        // prompt — see image-generator.js where bare "Brown"
        // collapses to dark chocolate and tints the hero shots.
        return {
          name: o.value,
          originalValue: o.originalValue || o.value,
          hex: claudeHexLookup[originalKey] || claudeHexLookup[normalizedKey] || null,
        };
      });
    } else {
      productData.colors = [{ name: "default", originalValue: "default", hex: null }];
    }

    // Sort colors by reference uniformity (studio-like first) so the
    // first color — which becomes the style master in image-generator
    // — is always anchored on the cleanest available reference. We
    // score using the ORIGINAL competitor photos (snapshot above)
    // because the isolated versions all share the same uniform
    // backdrop and would tie. Lookup tries direct color.name match
    // first, then originalValue, then case-insensitive over keys —
    // mirrors findReference's fuzzy semantics in image-generator.js.
    if (productData.colors.length > 1) {
      const scoreEntries = await Promise.all(
        Object.entries(originalReferencePaths).map(async ([key, refPath]) => {
          try {
            const score = await scoreBackgroundUniformity(refPath);
            return [key, score];
          } catch (err) {
            console.warn(`[ai-lister:pipeline] uniformity scoring failed for ${key}: ${err.message}`);
            return [key, 0];
          }
        }),
      );
      const scoreMap = Object.fromEntries(scoreEntries);
      const lookupScore = (color) => {
        if (scoreMap[color.name] != null) return scoreMap[color.name];
        if (color.originalValue && scoreMap[color.originalValue] != null) {
          return scoreMap[color.originalValue];
        }
        const lc = (color.name || "").toLowerCase();
        for (const [k, v] of Object.entries(scoreMap)) {
          if (k.toLowerCase() === lc) return v;
        }
        return 0;
      };
      productData.colors.sort((a, b) => lookupScore(b) - lookupScore(a));
      console.log(
        `[ai-lister:pipeline] colors re-sorted by reference uniformity: ${productData.colors.map((c) => `${c.name}=${lookupScore(c).toFixed(2)}`).join(", ")}`,
      );
    }

    emit({
      type: "step",
      step: "scrape",
      status: "done",
      data: {
        title: productData.original_title,
        lamp_type: productData.lamp_type,
        materials: productData.materials,
        colors: productData.colors,
      },
    });
    emitMeta();

    // ===== STEP 2: CONTENT ==================================================
    checkCancel();
    emit({ type: "step", step: "content", status: "started", message: "Generating title + description…" });

    let lampDescription, content;
    try {
      lampDescription = await generateLampDescription(productData, signal);
      claudeCalls += 1; // lamp-description Claude call
      emit({ type: "progress", step: "content", detail: "lamp_description_done", data: { lampDescription } });

      content = await generateContent(productData, signal);
      claudeCalls += 1; // content-generation Claude call
      // Lock the Light Colour spec to the actual variant axis so the
      // product page's specifications block matches the variant
      // dropdown options. Drops empty "Label:" rows too.
      if (content && typeof content.specifications === "string") {
        content.specifications = normaliseSpecifications(content.specifications);
      }
      await fs.writeFile(
        path.join(outputDir, "content.json"),
        JSON.stringify({ ...content, lampDescription }, null, 2),
      );
    } catch (err) {
      if (!isCancellation(err)) {
        emit({ type: "error", step: "content", error: err.message });
      }
      throw err;
    }

    emit({ type: "step", step: "content", status: "done", data: content });
    emitMeta();

    // ===== STEP 3: IMAGES ===================================================
    checkCancel();
    const totalImages = (productData.colors?.length || 1) * 4;
    let imageCount = 0;
    emit({
      type: "step",
      step: "images",
      status: "started",
      message: `Generating ${totalImages} images…`,
      total: totalImages,
    });

    let images;
    try {
      images = await generateAllImages(
        productData,
        lampDescription,
        outputDir,
        content.title,
        referenceImageMap,
        async (color, info) => {
          imageCount++;
          if (!info.error) imageCalls += 1; // billable gpt-image-2 call

          // QA validation skipped for speed — re-enable if needed
          let qa = null;

          emit({
            type: "image",
            color,
            imageType: info.type,
            name: info.name,
            filename: info.filename || null,
            path: info.path || null,
            error: info.error || null,
            qa,
            progress: `${imageCount}/${totalImages}`,
          });
          emitMeta();
        },
        null,
        shouldCancel,
        signal,
      );
    } catch (err) {
      // Don't emit a step-level 'error' badge for cancellations — the
      // outer handler reports it as 'cancelled' instead, which the UI
      // styles differently from a hard failure.
      if (!isCancellation(err)) {
        emit({ type: "error", step: "images", error: err.message });
      }
      throw err;
    }

    emit({ type: "step", step: "images", status: "done", data: { count: imageCount } });
    emitMeta();

    // ===== STEP 4: UPLOAD ===================================================
    checkCancel();
    if (skipUpload) {
      emit({ type: "step", step: "upload", status: "skipped", message: "Skipped by caller" });
      emit({ type: "complete", status: "success", shopify: null, outputDir });
      return { skipped: true, outputDir };
    }

    emit({ type: "step", step: "upload", status: "started", message: "Uploading draft to Shopify…" });

    let result;
    try {
      // onUsage fires once per Anthropic call the uploader makes
      // (currently: collection-resolver's ai_match step). Keep the
      // widget's running cost honest.
      const onUploaderUsage = () => {
        claudeCalls += 1;
        emitMeta();
      };
      result = await uploadToShopify(content, productData, images, onUploaderUsage, storeSlug, signal);
      await fs.writeFile(
        path.join(outputDir, "shopify.json"),
        JSON.stringify(result, null, 2),
      );
    } catch (err) {
      if (isCancellation(err)) throw err;

      // ── NON-FATAL UPLOAD ERROR ──────────────────────────────────────────
      // All 4 images are already saved locally — the run was successful.
      // A network timeout / wrong Shopify URL should NOT wipe out the
      // generated images. Show a clear warning and continue to complete.
      console.warn(`[ai-lister:pipeline] Shopify upload failed (non-fatal): ${err.message}`);
      console.warn(`[ai-lister:pipeline] Images saved locally in: ${outputDir}`);
      console.warn(`[ai-lister:pipeline] Fix SHOPIFY_STORE_6_URL in .env and re-run to upload.`);

      emit({
        type: "step",
        step: "upload",
        status: "warning",
        message: `Shopify upload skipped — ${err.message.includes("testingdevelopment") || err.message.includes("CONNECT_TIMEOUT") || err.message.includes("fetch failed")
          ? "Store URL is not reachable. Update SHOPIFY_STORE_6_URL in your .env file with your real Shopify domain."
          : err.message}`,
      });

      // Still write manifest and complete successfully so images show.
      try {
        await writeManifest({ runId, storeSlug, sourceUrl: url, content, shopifyResult: null, lampDescription });
      } catch { /* swallow */ }

      emit({ type: "complete", status: "success", shopify: null, outputDir });
      return { skipped: true, reason: "upload_failed", outputDir };
    }

    emit({ type: "step", step: "upload", status: "done", data: result });
    emitMeta();

    // Persist a compact manifest for this run. The folder itself
    // stays put for 48h (the operator review window) — the sweep
    // logic in cleanup.js handles deletion later. Manifest write is
    // best-effort: if it fails, the upload was still successful so
    // we report success and just log the warning.
    try {
      await writeManifest({
        runId,
        storeSlug,
        sourceUrl: url,
        content,
        shopifyResult: result,
        lampDescription,
      });
    } catch (manifestErr) {
      console.warn(`[ai-lister:pipeline] manifest write failed for ${runId}: ${manifestErr.message}`);
    }

    emit({ type: "complete", status: "success", shopify: result, outputDir });
    return result;
  } catch (err) {
    if (isCancellation(err)) {
      // Operator pressed Stop. Either our own CANCELLED checkpoint
      // tripped, or an SDK call rejected with AbortError after the
      // controller was aborted. Surface a dedicated terminal event so
      // the UI can render this as a deliberate cancel (neutral colour)
      // rather than a red failure badge.
      console.log(`[ai-lister:pipeline] Run cancelled by operator: ${runId}`);
      emit({ type: "cancelled", message: "Run cancelled by operator" });
      emit({ type: "complete", status: "cancelled", outputDir });
      return { cancelled: true, outputDir };
    }
    throw err;
  } finally {
    if (eventsLogHandle) {
      try { await eventsLogHandle.close(); } catch { /* already closed */ }
    }
  }
}
