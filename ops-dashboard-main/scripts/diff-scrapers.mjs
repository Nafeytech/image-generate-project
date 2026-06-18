// Runtime parity test for the AI Lister scrape step.
// Imports BOTH the standalone lamp-listing-pipeline's scraper AND the
// migrated ops-dashboard scraper. Runs them against the same URL.
// Compares the resulting `variants` structure deeply, so any
// reference-linking or color-assignment difference caused by the
// migration shows up as a concrete diff (not "byte-equivalent code").
//
// Cost: zero OpenAI / Shopify spend. Anthropic call for extraction
// runs once per scraper (~$0.02). No image generation.
//
// Run:
//   node scripts/diff-scrapers.mjs

import "dotenv/config";
import { writeFile, mkdir } from "node:fs/promises";

import { scrapeProduct as sourceScrape } from
  "/Users/stanhendrix/business-projects/automations/lamp-listing-pipeline/src/modules/scraper.js";
import { scrapeProduct as migratedScrape } from
  "../src/modules/ai-lister/scraper.js";

const URL =
  process.env.AI_LISTER_TEST_URL ||
  "https://lassonliving.com/products/japanese-minimalist-wooden-pleated-fabric-led-table-lamp-1-light?variant=52465797431642";

const TMP = "/tmp/ai-lister-parity";

function summarise(data, label) {
  const v = data.variants;
  if (!v) return { label, variants: null };
  const out = {
    label,
    lamp_type: data.lamp_type,
    main_image_url: data.main_image_url,
    colors: data.colors?.map((c) => c.name) || [],
    colorImageMap: data.colorImageMap,
    primary: v.primary
      ? {
          name: v.primary.name,
          type: v.primary.type,
          imageEligible: v.primary.imageEligible,
          options: v.primary.options.map((o) => ({
            value: o.value,
            originalValue: o.originalValue,
            generateAiImages: o.generateAiImages,
            refs: (o.referenceImages || []).map((r) => ({
              url: r.url,
              role: r.role,
              type: r.type,
              linkSource: r.linkSource,
              detailConfidence: r.detailConfidence,
            })),
          })),
        }
      : null,
    secondary: v.secondary?.map((d) => ({
      name: d.name,
      type: d.type,
      imageEligible: d.imageEligible,
      values: d.options.map((o) => o.value),
    })) || [],
  };
  return out;
}

(async () => {
  console.log("[parity] URL:", URL);
  await mkdir(TMP, { recursive: true });

  // Run sequentially — Playwright instances stomp each other if
  // started concurrently against the same userAgent.
  console.log("\n[parity] running SOURCE scraper…");
  const t1 = Date.now();
  const sourceData = await sourceScrape(URL, (s) => process.stdout.write(`  source: ${s}\n`));
  console.log(`[parity] source done in ${((Date.now() - t1) / 1000).toFixed(1)}s`);

  console.log("\n[parity] running MIGRATED scraper…");
  const t2 = Date.now();
  const migratedData = await migratedScrape(URL, (s) => process.stdout.write(`  migrated: ${s}\n`));
  console.log(`[parity] migrated done in ${((Date.now() - t2) / 1000).toFixed(1)}s`);

  // Persist full outputs side by side for ad-hoc inspection.
  await writeFile(`${TMP}/source.json`, JSON.stringify(sourceData, null, 2));
  await writeFile(`${TMP}/migrated.json`, JSON.stringify(migratedData, null, 2));

  // Build comparable summaries (drops the noisy bits — title text,
  // raw image_urls, etc. — that are content-extraction quirks rather
  // than reference-linking / color-assignment behaviour).
  const sSum = summarise(sourceData, "source");
  const mSum = summarise(migratedData, "migrated");
  await writeFile(`${TMP}/source.summary.json`, JSON.stringify(sSum, null, 2));
  await writeFile(`${TMP}/migrated.summary.json`, JSON.stringify(mSum, null, 2));

  // Diff the summaries field-by-field. Anything that comes out as
  // mismatch is a real runtime behavioural difference between the
  // two scrapers — exactly what the parity audit is looking for.
  const mismatches = [];
  function compare(path, a, b) {
    if (typeof a !== typeof b) {
      mismatches.push({ path, source: a, migrated: b });
      return;
    }
    if (a === null || typeof a !== "object") {
      if (a !== b) mismatches.push({ path, source: a, migrated: b });
      return;
    }
    if (Array.isArray(a)) {
      if (!Array.isArray(b) || a.length !== b.length) {
        mismatches.push({
          path,
          source: `array len ${a.length}`,
          migrated: `array len ${b?.length ?? "non-array"}`,
        });
        const min = Math.min(a.length, b?.length ?? 0);
        for (let i = 0; i < min; i++) compare(`${path}[${i}]`, a[i], b[i]);
        return;
      }
      for (let i = 0; i < a.length; i++) compare(`${path}[${i}]`, a[i], b[i]);
      return;
    }
    const keys = new Set([...Object.keys(a), ...Object.keys(b)]);
    for (const k of keys) {
      compare(path ? `${path}.${k}` : k, a[k], b[k]);
    }
  }
  compare("", sSum, mSum);

  console.log(`\n[parity] outputs saved to ${TMP}/`);
  if (mismatches.length === 0) {
    console.log("[parity] OK — no behavioural differences between source and migrated.");
  } else {
    console.log(`[parity] FOUND ${mismatches.length} BEHAVIOURAL DIFFERENCE(S):`);
    for (const m of mismatches) {
      console.log(`  ${m.path}`);
      console.log(`    source:   ${JSON.stringify(m.source)}`);
      console.log(`    migrated: ${JSON.stringify(m.migrated)}`);
    }
  }
})().catch((err) => {
  console.error("[parity] FATAL:", err);
  process.exit(1);
});
