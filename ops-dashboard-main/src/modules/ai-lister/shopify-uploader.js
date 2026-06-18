// AI Lister Shopify uploader — creates a draft product on Monta Living
// (SHOPIFY_STORE_5) with the generated content + images.
//
// Migrated from automations/lamp-listing-pipeline. Pipeline behaviour
// (Client Credentials Grant, draft status, specifications metafield as
// rich_text_field, per-color × per-light-temperature variant grid,
// alt-text composition) is unchanged. Phase-1 differences:
//   - Reads SHOPIFY_STORE_5_URL / _CLIENT_ID / _CLIENT_SECRET (re-uses
//     the Monta Living credentials already wired up for sync).
//   - Reads `vendor` from src/stores/monta-living/config.json instead
//     of a hardcoded string, so future stores reuse the same code.
//   - Adds [ai-lister] log prefix to match the rest of ops-dashboard.

import fs from "fs/promises";
import path from "path";
import { readFile } from "fs/promises";
import { fileURLToPath } from "url";

import { resolveCollectionHandles } from "../collection-resolver.js";
import { generateSku } from "../normalizer.js";

export const API_VERSION = "2026-04";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const STORES_DIR = path.resolve(__dirname, "..", "..", "stores");

// Single source of truth for the lamp variant's "Light Colour" axis.
// Used both by the variants array we POST to Shopify AND by the
// pipeline's spec-normalisation pass that overwrites whatever Claude
// extracted with this exact list — so the specifications block on the
// product page always matches the actual variant options.
export const LIGHT_COLOURS = ["Warm White", "3 Light Colours", "Cold White"];

// Per-slug token cache so multi-store usage doesn't collide. Each
// entry is { token, expiresAt }. Tokens are issued with a 24h TTL by
// Shopify's Client Credentials Grant; we evict 5 min before expiry.
const tokenCacheBySlug = new Map();

export async function getAccessToken(storeConfig) {
  const slug = storeConfig.slug;
  const cached = tokenCacheBySlug.get(slug);
  if (cached && Date.now() < cached.expiresAt - 300000) {
    return cached.token;
  }

  const shopUrl = readShopUrl(storeConfig);
  const envPrefix = storeConfig.envPrefix;
  const clientId = process.env[`${envPrefix}_CLIENT_ID`];
  const clientSecret = process.env[`${envPrefix}_CLIENT_SECRET`];

  if (!shopUrl || !clientId || !clientSecret) {
    throw new Error(
      `Missing ${envPrefix}_URL / ${envPrefix}_CLIENT_ID / ${envPrefix}_CLIENT_SECRET in .env (store '${slug}')`,
    );
  }

  // Pre-flight: detect obviously fake placeholder URLs before wasting 10s on a connect timeout.
  const placeholderPatterns = ["yourstore", "example-store", "placeholder", "dummy-store", "test123store"];
  const isPlaceholder = placeholderPatterns.some((p) => shopUrl.toLowerCase() === p + ".myshopify.com");
  if (isPlaceholder) {
    throw new Error(
      `Shopify URL "${shopUrl}" looks like a placeholder. ` +
      `Please update ${envPrefix}_URL in your .env file with your real Shopify store domain.`
    );
  }

  console.log(`[ai-lister] Requesting Shopify access token (${storeConfig.name || slug})…`);

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 15000);

  let res;
  try {
    res = await fetch(`https://${shopUrl}/admin/oauth/access_token`, {
      method: "POST",
      signal: controller.signal,
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        Accept: "application/json",
      },
      body: new URLSearchParams({
        grant_type: "client_credentials",
        client_id: clientId,
        client_secret: clientSecret,
      }).toString(),
    });
  } finally {
    clearTimeout(timeoutId);
  }

  if (!res.ok) {
    const error = await res.text();
    throw new Error(`Failed to get Shopify token (${slug}): ${res.status} ${error}`);
  }

  const data = await res.json();
  const token = data.access_token;
  tokenCacheBySlug.set(slug, {
    token,
    expiresAt: Date.now() + 24 * 60 * 60 * 1000,
  });

  console.log(`[ai-lister] Shopify access token acquired (${slug})`);
  return token;
}


export function readShopUrl(storeConfig) {
  const raw = process.env[`${storeConfig.envPrefix}_URL`];
  if (!raw) return null;
  return raw.replace(/^https?:\/\//, "").replace(/\/+$/, "");
}

// Per-slug store-config cache. Loads src/stores/{slug}/config.json
// once and keeps it for the process lifetime. On missing/broken file
// we fall back to a minimal config so the upload still completes
// (vendor defaults to the slug, no collections assigned).
const storeConfigCacheBySlug = new Map();
export async function readStoreConfig(slug) {
  if (storeConfigCacheBySlug.has(slug)) return storeConfigCacheBySlug.get(slug);
  let cfg;
  try {
    const json = await readFile(path.join(STORES_DIR, slug, "config.json"), "utf8");
    cfg = JSON.parse(json);
    if (!cfg.slug) cfg.slug = slug;
  } catch {
    cfg = { slug, vendor: slug };
  }
  storeConfigCacheBySlug.set(slug, cfg);
  return cfg;
}

/**
 * Upload a complete product to Shopify as a draft.
 *
 * storeSlug (optional, default "monta-living"): which store config and
 * Shopify-creds env-prefix to use. Other AI-Lister-enabled stores can
 * piggy-back on this code path by setting aiListingEnabled in their
 * own config.json.
 *
 * onUsage (optional): invoked once per Anthropic call the uploader makes
 * indirectly via collection-resolver. Used by pipeline.js to bump its
 * Claude-call counter so the cost widget reflects this expense.
 */
export async function uploadToShopify(content, productData, images, onUsage, storeSlug = "monta-living", signal) {
  const storeConfig = await readStoreConfig(storeSlug);
  const shopUrl = readShopUrl(storeConfig);
  const token = await getAccessToken(storeConfig);
  const vendor = storeConfig.vendor || storeConfig.name || storeSlug;
  // Wrap the closure's signal into every fetch we make so the
  // operator's Stop click aborts in-flight Shopify calls too. Helper
  // funcs defined outside this scope (addProductToCollections) take
  // signal explicitly.
  const sfetch = (u, o = {}) => fetch(u, signal ? { ...o, signal } : o);

  const baseUrl = `https://${shopUrl}/admin/api/${API_VERSION}`;
  const headers = {
    "X-Shopify-Access-Token": token,
    "Content-Type": "application/json",
  };

  console.log("[ai-lister] Uploading to Shopify as draft…");

  // Lamp-specific variant axis. For other product types later this
  // should move to the per-store config (e.g. monta-living/config.json
  // could carry a `variantAxes: ["Colour", "Light Colour"]` field).
  const rawColors = Object.keys(images);
  const normalizedColors = rawColors.map(normalizeColor);
  const price = roundPrice(productData.price);
  // Per-variant SKU using the store's prefix (e.g. ML-A4F2K9).
  // Falls back to "ML" if the operator hasn't set one in config.json
  // — matches the existing Lister's behaviour and avoids producing
  // an "XX-…" placeholder in production.
  const skuPrefix = storeConfig.skuPrefix || "ML";

  const product = {
    product: {
      title: content.title,
      body_html: content.description_html,
      vendor,
      product_type: formatType(productData.lamp_type),
      tags: "",
      status: "draft",
      metafields_global_title_tag: content.title,
      metafields_global_description_tag: content.seo_description,
      options: [
        { name: "Colour" },
        { name: "Light Colour" },
      ],
      variants: normalizedColors.flatMap((c) =>
        LIGHT_COLOURS.map((lc) => ({
          option1: c,
          option2: lc,
          price: String(price),
          sku: generateSku(skuPrefix),
          requires_shipping: true,
          inventory_management: "shopify",
        }))
      ),
    },
  };

  console.log(`[ai-lister] Creating product: "${content.title}" with payload:`, JSON.stringify(product, null, 2));

  const res = await sfetch(`${baseUrl}/products.json`, {
    method: "POST",
    headers,
    body: JSON.stringify(product),
  });

  if (!res.ok) throw new Error(`Shopify error: ${res.status} ${await res.text()}`);

  const { product: created } = await res.json();
  console.log(`[ai-lister] Product created (ID: ${created.id}) — STATUS: DRAFT`);

  // Save specifications metafield (custom.specifications, type: rich_text_field)
  if (content.specifications) {
    const mfRes = await sfetch(`${baseUrl}/products/${created.id}/metafields.json`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        metafield: {
          namespace: "custom",
          key: "specifications",
          value: toRichText(content.specifications),
          type: "rich_text_field",
        },
      }),
    });
    if (mfRes.ok) {
      const mfData = await mfRes.json();
      console.log(`[ai-lister] Specifications metafield saved (ID: ${mfData.metafield?.id})`);
    } else {
      console.error(`[ai-lister] Specifications metafield failed (HTTP ${mfRes.status}): ${await mfRes.text()}`);
    }
  }

  // Upload images
  console.log("[ai-lister] Uploading images…");
  // Per-image record for the manifest. Captures the Shopify CDN URL +
  // image ID returned in the upload response, which is what the
  // cleanup-sweep verifies against later.
  const uploadedImages = [];

  for (let rawIdx = 0; rawIdx < rawColors.length; rawIdx++) {
    const rawColorName = rawColors[rawIdx];
    const normalizedColorName = normalizedColors[rawIdx];
    // All variant IDs for this colour (all 3 light colour options)
    const colourVariantIds = created.variants
      .filter((v) => v.option1 === normalizedColorName)
      .map((v) => v.id);

    // Sort images into the canonical display order before uploading.
    // Parallel generation completes in random order — without sorting,
    // the first uploaded image becomes Shopify's featured/main image.
    // We always want: hero_on → hero_off → close_up → lifestyle.
    const IMAGE_UPLOAD_ORDER = ["hero_on", "hero_off", "close_up", "lifestyle"];
    const sortedImages = [...(images[rawColorName] || [])].sort((a, b) => {
      const ai = IMAGE_UPLOAD_ORDER.indexOf(a.type);
      const bi = IMAGE_UPLOAD_ORDER.indexOf(b.type);
      return (ai === -1 ? 99 : ai) - (bi === -1 ? 99 : bi);
    });

    for (let i = 0; i < sortedImages.length; i++) {
      const img = sortedImages[i];

      if (img.error) continue;

      const imageBuffer = await fs.readFile(img.path);
      const imgRes = await sfetch(`${baseUrl}/products/${created.id}/images.json`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          image: {
            attachment: imageBuffer.toString("base64"),
            filename: img.filename,
            alt: buildAltText(content.title, normalizedColorName, img.type),
            variant_ids: i === 0 ? colourVariantIds : [],
          },
        }),
      });

      if (imgRes.ok) {
        // Parse the response body to capture the Shopify image ID +
        // CDN URL — those are the ground truth for the manifest and
        // the cleanup-sweep verification.
        try {
          const data = await imgRes.json();
          if (data?.image?.src) {
            uploadedImages.push({
              color: normalizedColorName,
              type: img.type,
              shopifyImageId: data.image.id,
              cdnUrl: data.image.src,
              filename: img.filename,
            });
          }
        } catch (parseErr) {
          console.warn(`[ai-lister] Could not parse image upload response for ${normalizedColorName}/${img.type}: ${parseErr.message}`);
        }
        console.log(`[ai-lister] image ✓ ${normalizedColorName} — ${img.name}`);
      } else {
        console.error(`[ai-lister] image ✗ ${normalizedColorName} — ${img.name}: ${await imgRes.text()}`);
      }
      await new Promise((r) => setTimeout(r, 500));
    }
  }

  // Collection assignment — pick handles via collection-resolver
  // (ai_match mode for Monta Living: Claude maps the lamp_type +
  // title against the live Shopify collection list, blacklisted
  // titles excluded). Best-effort: any failure here is logged but
  // never blocks the upload.
  let collectionsAdded = [];
  try {
    const handles = await resolveCollectionHandles({
      storeConfig,
      product: { title: content.title },
      audience: null,
      productType: formatType(productData.lamp_type),
      onUsage,
    });
    if (handles.length > 0) {
      console.log(`[ai-lister] resolved collection handles: ${JSON.stringify(handles)}`);
      collectionsAdded = await addProductToCollections({
        baseUrl, headers, productId: created.id, handles, signal,
      });
      console.log(`[ai-lister] collections added: ${JSON.stringify(collectionsAdded)}`);
    } else {
      console.log("[ai-lister] no collection handles resolved — product uploaded without collections");
    }
  } catch (err) {
    console.warn(`[ai-lister] collection assignment failed: ${err.message}`);
  }

  return {
    id: created.id,
    title: created.title,
    status: created.status,
    admin_url: `https://${shopUrl}/admin/products/${created.id}`,
    variants: created.variants.length,
    collections: collectionsAdded,
    images: uploadedImages,
  };
}

// Resolve a handle to a collection ID (custom first, smart as fallback)
// and POST to /collects.json. Smart collections are rule-based and
// can't be joined directly via the API — we log a hint instead.
async function addProductToCollections({ baseUrl, headers, productId, handles, signal }) {
  const sfetch = (u, o = {}) => fetch(u, signal ? { ...o, signal } : o);
  const added = [];
  for (const handle of handles) {
    const params = `handle=${encodeURIComponent(handle)}&fields=id,handle,title`;

    let info = null;
    try {
      const r = await sfetch(`${baseUrl}/custom_collections.json?${params}`, { headers });
      if (r.ok) {
        const d = await r.json();
        if (d.custom_collections?.length) {
          const c = d.custom_collections[0];
          info = { id: c.id, handle: c.handle, title: c.title, kind: "custom" };
        }
      }
    } catch (err) {
      console.warn(`[ai-lister] custom_collections lookup failed for '${handle}': ${err.message}`);
    }

    if (!info) {
      try {
        const r = await sfetch(`${baseUrl}/smart_collections.json?${params}`, { headers });
        if (r.ok) {
          const d = await r.json();
          if (d.smart_collections?.length) {
            const c = d.smart_collections[0];
            info = { id: c.id, handle: c.handle, title: c.title, kind: "smart" };
          }
        }
      } catch (err) {
        console.warn(`[ai-lister] smart_collections lookup failed for '${handle}': ${err.message}`);
      }
    }

    if (!info) {
      console.warn(`[ai-lister] collection handle '${handle}' not found — skipping`);
      continue;
    }
    if (info.kind === "smart") {
      console.warn(
        `[ai-lister] collection '${handle}' is smart (rule-based) — Shopify auto-assigns via tags, ` +
        `the API can't add manually. Confirm the product's tags match the collection's rules.`,
      );
      continue;
    }

    try {
      const r = await sfetch(`${baseUrl}/collects.json`, {
        method: "POST",
        headers,
        body: JSON.stringify({ collect: { product_id: productId, collection_id: info.id } }),
      });
      if (r.ok) {
        added.push(handle);
        console.log(`[ai-lister] collection ✓ ${handle}`);
      } else {
        console.warn(`[ai-lister] collection ✗ ${handle}: HTTP ${r.status} ${await r.text()}`);
      }
    } catch (err) {
      console.warn(`[ai-lister] collection ✗ ${handle}: ${err.message}`);
    }
  }
  return added;
}

function formatType(t) {
  const m = { ceiling_light: "Ceiling Light", pendant_light: "Pendant Light", table_lamp: "Table Lamp", wall_light: "Wall Light", floor_lamp: "Floor Lamp", desk_lamp: "Desk Lamp" };
  return m[t] || "Light";
}

function roundPrice(raw) {
  const num = parseFloat(String(raw).match(/[\d.]+/)?.[0] || "0");
  const n = Math.round((num + 0.05) / 5);
  return Math.max(n * 5 - 0.05, 4.95).toFixed(2);
}

function normalizeColor(raw) {
  // Multi-part variant names (e.g. "Small / Black"): normalize each part separately so the size info isn't lost
  if (raw.includes("/")) {
    return raw.split("/").map((p) => normalizeColor(p.trim())).filter(Boolean).join(" / ");
  }
  const lower = raw.toLowerCase().trim();
  if (lower.includes("white") || lower.includes("wit")) return "White";
  if (lower.includes("beige") || lower.includes("cream") || lower.includes("sand")) return "Beige";
  if (lower.includes("brown") || lower.includes("bruin")) return "Brown";
  if (lower.includes("walnut") || lower.includes("walnoot")) return "Walnut";
  if (lower.includes("wood") || lower.includes("hout") || lower.includes("oak") || lower.includes("teak")) return "Wood";
  if (lower.includes("black") || lower.includes("zwart")) return "Black";
  if (lower.includes("gold") || lower.includes("goud")) return "Gold";
  if (lower.includes("brass") || lower.includes("messing")) return "Brass";
  if (lower.includes("chrome") || lower.includes("chroom") || lower.includes("silver") || lower.includes("zilver")) return "Chrome";
  if (lower.includes("grey") || lower.includes("gray") || lower.includes("grijs")) return "Grey";
  return raw.charAt(0).toUpperCase() + raw.slice(1);
}

const IMAGE_ALT_TEXT = {
  hero_on: "product photo, lamp on, studio background",
  hero_off: "product photo, lamp off, studio background",
  close_up: "close-up material and finish detail",
  lifestyle: "lifestyle interior photo, Scandinavian style",
};

function buildAltText(title, color, type) {
  return `${title} — ${color} — ${IMAGE_ALT_TEXT[type] || type}`;
}

// Converts "Label: Value" lines to Shopify rich_text_field JSON.
// All lines collapse into a SINGLE paragraph separated by `\n` so
// there's no inter-paragraph margin on the storefront — matches the
// dashboard preview which has `gap: 0` on the specs grid. All text
// is plain weight on operator preference (no bold labels in the
// Specifications tab content).
function toRichText(plainText) {
  const lines = plainText.split("\n").map((l) => l.trim()).filter(Boolean);
  const children = [];
  lines.forEach((line, idx) => {
    const suffix = idx === lines.length - 1 ? "" : "\n";
    children.push({ type: "text", value: line + suffix });
  });
  return JSON.stringify({
    type: "root",
    children: [{ type: "paragraph", children }],
  });
}
