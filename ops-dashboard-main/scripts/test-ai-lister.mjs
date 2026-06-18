// Phase 1 smoke-test for the AI Lister migration. Exercises the
// pipeline end-to-end EXCEPT the Shopify upload — to keep cost down
// and avoid polluting Monta Living with draft products during dev.
//
// What this script does:
//   1. scrapeProduct(TEST_URL)            — Playwright + Claude
//   2. generateContent + generateLampDescription
//   3. downloads the FIRST color's primary reference image
//   4. generateAllImages with that one color limited to 'hero_on'
//      so we pay for exactly one OpenAI image call.
//
// What it does NOT do:
//   - Upload to Shopify (the uploader has its own credentials path
//     and is exercised manually once Phase 2 wires it into the API).
//
// Run with:
//   node scripts/test-ai-lister.mjs
//
// Env required:
//   ANTHROPIC_API_KEY  (already present for ops-dashboard)
//   OPENAI_API_KEY     (new — see .env.example)

import "dotenv/config";
import path from "node:path";
import { mkdir, writeFile, readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import { scrapeProduct } from "../src/modules/ai-lister/scraper.js";
import {
  generateContent,
  generateLampDescription,
} from "../src/modules/ai-lister/content-generator.js";
import { generateAllImages } from "../src/modules/ai-lister/image-generator.js";
import { IMAGE_ORDER } from "../src/modules/ai-lister/prompts/image-templates.js";

// Pick a stable, public, simple lamp product page. Anyone can swap
// this with any URL by setting AI_LISTER_TEST_URL in the env.
const TEST_URL =
  process.env.AI_LISTER_TEST_URL ||
  "https://www.lights.co.uk/aino-floor-lamp.html";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const RUN_ID = `test-${new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19)}`;
const RUN_DIR = path.join(REPO_ROOT, "data", "ai-lister-runs", RUN_ID);

function bannerStart(label) {
  const t = Date.now();
  console.log(`\n=== ${label} ===`);
  return () => {
    const elapsed = ((Date.now() - t) / 1000).toFixed(1);
    console.log(`=== ${label} done in ${elapsed}s ===\n`);
  };
}

async function downloadFirstColorRef(productData, runDir) {
  // Walk the variants tree to find the first image-eligible color
  // and pull its primary reference URL. Falls back to the
  // colorImageMap "__default__" entry if no variant was identified.
  const v = productData.variants || {};
  const dims = [];
  if (v.primary && v.primary.imageEligible) dims.push(v.primary);
  for (const d of v.secondary || []) if (d.imageEligible) dims.push(d);

  for (const dim of dims) {
    for (const opt of dim.options) {
      const ref = (opt.referenceImages || [])[0];
      if (ref?.url) {
        return downloadAndSave(opt.value, ref.url, runDir);
      }
    }
  }

  const fallback = productData.colorImageMap?.__default__;
  if (fallback) return downloadAndSave("default", fallback, runDir);

  throw new Error("No reference image found in scrape result");
}

async function downloadAndSave(colorName, url, runDir) {
  console.log(`[test] downloading reference for '${colorName}': ${url}`);
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Reference download failed: ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  const filename = `_ref-${colorName.toLowerCase().replace(/[^a-z0-9]+/g, "-")}.jpg`;
  const filepath = path.join(runDir, filename);
  await writeFile(filepath, buf);
  return { colorName, path: filepath };
}

(async () => {
  console.log(`[test] AI Lister Phase 1 smoke test`);
  console.log(`[test] URL: ${TEST_URL}`);
  console.log(`[test] Output dir: ${RUN_DIR}`);
  await mkdir(RUN_DIR, { recursive: true });

  // Sanity: env vars present?
  for (const v of ["ANTHROPIC_API_KEY", "OPENAI_API_KEY"]) {
    if (!process.env[v]) {
      console.error(`[test] FATAL: ${v} not set`);
      process.exit(1);
    }
  }

  // ---- 1. Scrape ---------------------------------------------------------
  let done = bannerStart("STEP 1 / 3 — scrape");
  const productData = await scrapeProduct(TEST_URL, (s) => console.log(`[test] status: ${s}`));
  done();
  console.log(`[test] scraped title: ${productData.original_title}`);
  console.log(`[test] lamp_type: ${productData.lamp_type}`);
  console.log(`[test] colors: ${(productData.colors || []).map((c) => c.name).join(", ") || "(none)"}`);

  // ---- 2. Content generation --------------------------------------------
  done = bannerStart("STEP 2 / 3 — content + lamp description");
  const [content, lampDesc] = await Promise.all([
    generateContent(productData),
    generateLampDescription(productData),
  ]);
  done();
  console.log(`[test] generated title: ${content.title}`);
  console.log(`[test] lamp description: ${lampDesc}`);

  // ---- 3. Single image generation (hero_on only) ------------------------
  done = bannerStart("STEP 3 / 3 — generate 1 image (hero_on, first color)");
  const ref = await downloadFirstColorRef(productData, RUN_DIR);
  // Single-ref map per color — matches the post-refactor source
  // pipeline's image-generator signature (6 args, no
  // referenceFilesByColor).
  const referenceImageMap = { [ref.colorName]: ref.path };
  const limitedProductData = {
    ...productData,
    colors: [productData.colors[0] || { name: ref.colorName }],
  };
  let firstImageResolved = null;
  const onImage = (color, info) => {
    if (info.error) {
      console.error(`[test] image error: ${color}/${info.type} — ${info.error}`);
      return;
    }
    if (!firstImageResolved && info.type === "hero_on") {
      firstImageResolved = { color, info };
      console.log(`[test] hero_on saved: ${info.path}`);
    }
  };

  const results = await generateAllImages(
    limitedProductData,
    lampDesc,
    RUN_DIR,
    content.title,
    referenceImageMap,
    onImage,
  );
  done();

  // ---- summary ---------------------------------------------------------
  const files = await readdir(RUN_DIR);
  console.log(`\n[test] files written to ${RUN_DIR}:`);
  for (const f of files) console.log(`  - ${f}`);

  const totalImages = Object.values(results).reduce((n, arr) => n + arr.length, 0);
  console.log(`\n[test] OK — ${totalImages} image(s) produced across ${Object.keys(results).length} color(s)`);
  console.log(`[test] (Shopify upload skipped on purpose — Phase 1 smoke test)`);
})().catch((err) => {
  console.error("[test] FATAL:", err);
  process.exit(1);
});
