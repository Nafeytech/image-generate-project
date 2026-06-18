// AI Lister cleanup helpers — manifest persistence + age-based folder
// sweep with Shopify-CDN verification.
//
// Lifecycle:
//   1. Pipeline upload step finishes successfully → writeManifest()
//      drops a compact JSON in data/ai-lister-manifests/<runId>.json.
//      The run-folder itself stays put.
//   2. 48 hours later, the next time the operator kicks off a new
//      run (or invokes the npm script), sweepOldRuns() walks the
//      folder, verifies each old run's product still has its images
//      live on Shopify, and removes the local folder.
//
// Manifest is the operator's permanent record of what was generated.
// Run folder is a 48h review window.

import path from "node:path";
import fs from "node:fs/promises";
import { fileURLToPath } from "node:url";

import {
  API_VERSION,
  getAccessToken,
  readShopUrl,
  readStoreConfig,
} from "./shopify-uploader.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..", "..", "..");
const RUNS_DIR = path.join(REPO_ROOT, "data", "ai-lister-runs");
const MANIFESTS_DIR = path.join(REPO_ROOT, "data", "ai-lister-manifests");

const DEFAULT_MIN_AGE_MS = 48 * 60 * 60 * 1000;

// Build + persist the run's manifest. Called from pipeline.js right
// after the Shopify upload step succeeds. The manifest is the
// long-lived record; the run folder is the (temporary) review window.
export async function writeManifest({
  runId,
  storeSlug,
  sourceUrl,
  content,
  shopifyResult,
  lampDescription,
}) {
  if (!runId) throw new Error("writeManifest: runId required");
  if (!shopifyResult || !shopifyResult.id) {
    throw new Error("writeManifest: shopifyResult.id required");
  }

  const manifest = {
    runId,
    completedAt: new Date().toISOString(),
    storeSlug: storeSlug || null,
    sourceUrl: sourceUrl || null,
    shopify: {
      productId: shopifyResult.id,
      adminUrl: shopifyResult.admin_url || null,
      title: shopifyResult.title || null,
      variantsCount: shopifyResult.variants || null,
      collections: shopifyResult.collections || [],
    },
    images: Array.isArray(shopifyResult.images) ? shopifyResult.images : [],
    prompts: {
      title: content?.title || null,
      description_html: content?.description_html || null,
      specifications: content?.specifications || null,
      seo_description: content?.seo_description || null,
      lampDescription: lampDescription || null,
    },
  };

  await fs.mkdir(MANIFESTS_DIR, { recursive: true });
  const manifestPath = path.join(MANIFESTS_DIR, `${runId}.json`);
  await fs.writeFile(manifestPath, JSON.stringify(manifest, null, 2));
  console.log(`[ai-lister:cleanup] manifest written: ${manifestPath}`);
  return manifestPath;
}

// Parse the timestamp from a runId. The pipeline names runs as
// `ai-lister-2026-05-04T13-05-11` — colons and dots replaced with
// dashes. We invert that to get an actual Date.
function parseRunIdTimestamp(runId) {
  const m = /^ai-lister-(\d{4}-\d{2}-\d{2})T(\d{2})-(\d{2})-(\d{2})$/.exec(runId);
  if (!m) return null;
  const iso = `${m[1]}T${m[2]}:${m[3]}:${m[4]}Z`;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : null;
}

// Read the manifest for a runId, or null if it doesn't exist yet.
async function readManifest(runId) {
  try {
    const raw = await fs.readFile(path.join(MANIFESTS_DIR, `${runId}.json`), "utf8");
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

// Read the run folder's shopify.json — the upload-result snapshot.
// Used as a fallback when no manifest exists yet (older runs).
async function readShopifyResult(outputDir) {
  try {
    const raw = await fs.readFile(path.join(outputDir, "shopify.json"), "utf8");
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

async function readJsonIfExists(filePath) {
  try {
    return JSON.parse(await fs.readFile(filePath, "utf8"));
  } catch {
    return null;
  }
}

// Live verify: GET /products/<id>.json and confirm the product
// exists with at least the expected number of images attached.
// Returns { ok, reason } so the caller can log a meaningful message.
async function verifyOnShopify({ storeSlug, productId, expectedImageCount }) {
  if (!storeSlug || !productId) {
    return { ok: false, reason: "missing storeSlug or productId" };
  }
  let storeConfig;
  try {
    storeConfig = await readStoreConfig(storeSlug);
  } catch (err) {
    return { ok: false, reason: `store config load failed: ${err.message}` };
  }
  const shopUrl = readShopUrl(storeConfig);
  if (!shopUrl) {
    return { ok: false, reason: `${storeConfig.envPrefix}_URL missing` };
  }
  let token;
  try {
    token = await getAccessToken(storeConfig);
  } catch (err) {
    return { ok: false, reason: `token error: ${err.message}` };
  }
  let res;
  try {
    res = await fetch(
      `https://${shopUrl}/admin/api/${API_VERSION}/products/${productId}.json`,
      { headers: { "X-Shopify-Access-Token": token, Accept: "application/json" } },
    );
  } catch (err) {
    return { ok: false, reason: `network: ${err.message}` };
  }
  if (res.status === 404) return { ok: false, reason: "product 404 on Shopify" };
  if (!res.ok) return { ok: false, reason: `HTTP ${res.status}` };
  let data;
  try {
    data = await res.json();
  } catch (err) {
    return { ok: false, reason: `parse error: ${err.message}` };
  }
  const product = data?.product;
  if (!product) return { ok: false, reason: "no product in response" };
  const liveImageCount = Array.isArray(product.images) ? product.images.length : 0;
  if (Number.isFinite(expectedImageCount) && liveImageCount < expectedImageCount) {
    return {
      ok: false,
      reason: `image count mismatch: live=${liveImageCount} expected≥${expectedImageCount}`,
    };
  }
  return { ok: true, product };
}

// Build a manifest from on-disk run data + a verified Shopify product.
// Used when sweeping a folder that doesn't have a manifest yet (older
// runs from before the manifest system existed).
async function buildManifestFromRun({ runId, outputDir, shopifyResult, product }) {
  const content = await readJsonIfExists(path.join(outputDir, "content.json"));
  const liveImages = Array.isArray(product?.images) ? product.images : [];
  const images = liveImages.map((img) => ({
    color: null,
    type: null,
    shopifyImageId: img.id,
    cdnUrl: img.src,
    filename: img.src ? img.src.split("/").pop().split("?")[0] : null,
  }));
  return {
    runId,
    completedAt: new Date().toISOString(),
    storeSlug: null,
    sourceUrl: content?.sourceUrl || null,
    shopify: {
      productId: shopifyResult.id,
      adminUrl: shopifyResult.admin_url || null,
      title: shopifyResult.title || product?.title || null,
      variantsCount: shopifyResult.variants || (product?.variants?.length ?? null),
      collections: shopifyResult.collections || [],
    },
    images,
    prompts: {
      title: content?.title || null,
      description_html: content?.description_html || null,
      specifications: content?.specifications || null,
      seo_description: content?.seo_description || null,
      lampDescription: content?.lampDescription || null,
    },
    rebuilt: true,
  };
}

// Sweep run folders in data/ai-lister-runs/. Folders younger than
// minAgeMs are skipped. Older folders are verified live on Shopify;
// if the product still exists with all expected images, the folder is
// deleted (and a manifest is generated if one didn't already exist).
//
// Returns a summary { scanned, cleaned, kept, errors, entries[] }.
// Entries[] is per-folder with { runId, status, reason }.
export async function sweepOldRuns({
  minAgeMs = DEFAULT_MIN_AGE_MS,
  dryRun = false,
} = {}) {
  const summary = {
    scanned: 0,
    cleaned: 0,
    kept: 0,
    errors: 0,
    entries: [],
  };
  let entries;
  try {
    entries = await fs.readdir(RUNS_DIR, { withFileTypes: true });
  } catch (err) {
    if (err.code === "ENOENT") return summary;
    throw err;
  }

  const now = Date.now();
  for (const ent of entries) {
    if (!ent.isDirectory()) continue;
    if (!ent.name.startsWith("ai-lister-")) continue;
    summary.scanned += 1;
    const runId = ent.name;
    const outputDir = path.join(RUNS_DIR, runId);

    const ts = parseRunIdTimestamp(runId);
    if (ts === null) {
      summary.kept += 1;
      summary.entries.push({ runId, status: "kept", reason: "unparseable runId" });
      continue;
    }
    const age = now - ts;
    if (age < minAgeMs) {
      summary.kept += 1;
      summary.entries.push({ runId, status: "kept", reason: `too young (${Math.round(age / 1000 / 60)}m)` });
      continue;
    }

    let manifest = await readManifest(runId);
    let shopifyResult = manifest?.shopify
      ? { id: manifest.shopify.productId, admin_url: manifest.shopify.adminUrl, title: manifest.shopify.title, variants: manifest.shopify.variantsCount, collections: manifest.shopify.collections }
      : null;
    if (!shopifyResult) {
      const fromDisk = await readShopifyResult(outputDir);
      if (fromDisk) shopifyResult = fromDisk;
    }
    if (!shopifyResult || !shopifyResult.id) {
      summary.kept += 1;
      summary.entries.push({ runId, status: "kept", reason: "no upload record" });
      continue;
    }

    // storeSlug is canonical on the manifest. Fallback: monta-living
    // (the only AI-Lister-enabled store at the time of writing). If
    // a future run on a different store lacks a manifest, the sweep
    // will need a smarter fallback.
    const storeSlug = manifest?.storeSlug || "monta-living";
    const expectedImageCount = manifest?.images?.length || null;

    const verify = await verifyOnShopify({
      storeSlug,
      productId: shopifyResult.id,
      expectedImageCount,
    });
    if (!verify.ok) {
      summary.kept += 1;
      summary.entries.push({ runId, status: "kept", reason: `verification failed: ${verify.reason}` });
      continue;
    }

    // Build a manifest if we didn't have one — folder is about to
    // disappear, so this is the operator's last chance to capture
    // what existed.
    if (!manifest) {
      try {
        const rebuilt = await buildManifestFromRun({
          runId, outputDir, shopifyResult, product: verify.product,
        });
        rebuilt.storeSlug = storeSlug;
        await fs.mkdir(MANIFESTS_DIR, { recursive: true });
        await fs.writeFile(
          path.join(MANIFESTS_DIR, `${runId}.json`),
          JSON.stringify(rebuilt, null, 2),
        );
      } catch (err) {
        summary.errors += 1;
        summary.entries.push({ runId, status: "error", reason: `manifest rebuild failed: ${err.message}` });
        continue;
      }
    }

    if (dryRun) {
      summary.entries.push({ runId, status: "would-clean", reason: `verified, age ${Math.round(age / 3600 / 1000)}h` });
      continue;
    }

    try {
      await fs.rm(outputDir, { recursive: true, force: true });
      summary.cleaned += 1;
      summary.entries.push({ runId, status: "cleaned", reason: `verified, age ${Math.round(age / 3600 / 1000)}h` });
    } catch (err) {
      summary.errors += 1;
      summary.entries.push({ runId, status: "error", reason: `delete failed: ${err.message}` });
    }
  }

  return summary;
}
