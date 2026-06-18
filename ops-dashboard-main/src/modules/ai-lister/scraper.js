// AI Lister scraper — extracts product data + per-variant reference
// image from a competitor's Shopify product page. Uses Playwright
// for the browser side and Claude Sonnet 4.6 for structured
// extraction.
//
// Re-migrated from automations/lamp-listing-pipeline (post-refactor:
// single-reference-per-variant via variant.featured_image.id, no
// multi-reference fan-out, no validator). Behaviour is byte-equivalent
// to that source — only the log prefix and prompts/ import path are
// adjusted for the ops-dashboard module layout.

import { chromium } from "playwright";
import { generateText } from "../../lib/claude-wrapper.js";
import { EXTRACTION_PROMPT } from "./prompts/content-templates.js";

// ============================================================================
// Dimension classification — module-level helpers
// ============================================================================

const LIGHT_COLOR_TERMS = new Set([
  "warm light", "warm white", "cold white", "cool white", "neutral white",
  "3 light colours", "daylight", "natural light", "light",
]);

// Voltage / plug dimensions are stripped entirely — they don't affect images and clutter the UI.
const VOLTAGE_LABEL_TERMS = [
  "voltage", "plug type", "power type", "volt", "110v", "220v",
  "eu plug", "us plug", "uk plug", "au plug", "socket", "stekker", "plug",
];

// Image-eligible dimensions: only these can produce AI-generated images.
const COLOR_LABEL_TERMS = ["color", "colour", "kleur", "finish", "farbe"];
const DESIGN_LABEL_TERMS = ["design", "pattern", "style", "model", "motief", "variant"];
const SIZE_LABEL_TERMS = ["size", "maat", "grootte", "größe", "dimension", "dimensions"];

function isLightColor(name) {
  const lower = (name || "").toLowerCase().trim();
  if (LIGHT_COLOR_TERMS.has(lower)) return true;
  if (/[/\\] *light$/i.test(lower) || /^light *[/\\]/i.test(lower)) return true;
  return false;
}

function isVoltageDimension(name) {
  if (!name) return false;
  const lower = name.toLowerCase().trim();
  return VOLTAGE_LABEL_TERMS.some((t) => lower.includes(t));
}

// Classify a dimension as image-eligible (color/design/size) or not (light/other).
// Light is detected first to avoid "Light Color" being misclassified as a color dimension.
function classifyDimension(opt) {
  const lowerName = (opt.name || "").toLowerCase().trim();
  const values = opt.values || [];

  const allValuesLight = values.length > 0 && values.every((v) => isLightColor(v));
  const nameSuggestsLight = /\blight\b|\bkelvin\b|\btemperature\b/i.test(lowerName);
  if (allValuesLight || nameSuggestsLight) {
    return { type: "light_color", imageEligible: false };
  }

  if (COLOR_LABEL_TERMS.some((t) => lowerName.includes(t))) return { type: "color", imageEligible: true };
  if (DESIGN_LABEL_TERMS.some((t) => lowerName.includes(t))) return { type: "design", imageEligible: true };
  // Size is detected and shown as a selectable option, but never gets its own AI-generated image set.
  if (SIZE_LABEL_TERMS.some((t) => lowerName.includes(t))) return { type: "size", imageEligible: false };
  return { type: "other", imageEligible: false };
}

// ============================================================================
// Color name normalization — applied AFTER reference linking, only to Color dims
// ============================================================================

// Fixed base palette: every Color option ends up mapped to one of these.
const BASE_COLORS = [
  "White", "Black", "Grey", "Brown", "Beige",
  "Yellow", "Orange", "Red", "Pink", "Purple", "Blue", "Green",
  "Gold", "Silver", "Bronze", "Wood", "Walnut", "Natural",
];
const BASE_COLOR_SET = new Set(BASE_COLORS.map((c) => c.toLowerCase()));

// Semantic synonyms for edge cases where no base-color word appears in the raw name.
const SEMANTIC_COLOR_MAP = {
  // → White
  cream: "White", ivory: "White", snow: "White", off: "White", pearl: "White", milk: "White",
  // → Black
  charcoal: "Black", ebony: "Black", onyx: "Black", graphite: "Black", jet: "Black",
  // → Grey
  gray: "Grey", grijs: "Grey", grau: "Grey", slate: "Grey", smoke: "Grey",
  anthracite: "Grey", stone: "Grey", pewter: "Grey",
  // → Brown
  chocolate: "Brown", coffee: "Brown", caramel: "Brown", taupe: "Brown",
  mocha: "Brown", chestnut: "Brown",
  // → Beige
  sand: "Beige", camel: "Beige", khaki: "Beige", oat: "Beige",
  linen: "Beige", tan: "Beige", nude: "Beige",
  // → Yellow
  mustard: "Yellow", lemon: "Yellow", wheat: "Yellow", honey: "Yellow",
  amber: "Yellow", canary: "Yellow",
  // → Orange
  rust: "Orange", terracotta: "Orange", peach: "Orange", coral: "Orange",
  apricot: "Orange", tangerine: "Orange",
  // → Red
  burgundy: "Red", crimson: "Red", scarlet: "Red", maroon: "Red",
  wine: "Red", cherry: "Red", ruby: "Red", brick: "Red",
  // → Pink
  rose: "Pink", blush: "Pink", magenta: "Pink", fuchsia: "Pink",
  salmon: "Pink", berry: "Pink",
  // → Purple
  lavender: "Purple", lilac: "Purple", violet: "Purple", plum: "Purple",
  aubergine: "Purple", mauve: "Purple", eggplant: "Purple",
  // → Blue
  navy: "Blue", indigo: "Blue", azure: "Blue", cobalt: "Blue",
  teal: "Blue", turquoise: "Blue", aqua: "Blue", denim: "Blue",
  sky: "Blue", royal: "Blue",
  // → Green
  olive: "Green", mint: "Green", sage: "Green", forest: "Green",
  emerald: "Green", jade: "Green", lime: "Green", moss: "Green", hunter: "Green",
  // → Gold
  brass: "Gold", champagne: "Gold",
  // → Silver
  chrome: "Silver", platinum: "Silver", steel: "Silver",
  // → Bronze
  copper: "Bronze",
  // → Wood
  oak: "Wood", teak: "Wood", pine: "Wood", bamboo: "Wood", maple: "Wood",
  // → Natural
  raw: "Natural", undyed: "Natural", unfinished: "Natural",
};

// Title-case a string while preserving existing separators (whitespace, hyphens, slashes).
function titleCase(str) {
  if (!str) return str;
  return str.toLowerCase().split(/(\s+|-|\/)/).map((part) => {
    if (/^\s+$|^-$|^\/$/.test(part)) return part;
    return part.charAt(0).toUpperCase() + part.slice(1);
  }).join("");
}

// Map a raw color name to its base color.
// Strategy 1: any token in the raw name that is itself a base color wins (first hit, raw-name order).
// Strategy 2: semantic synonym lookup per token.
// Strategy 3 (fallback): warn and return Title-Cased original.
function normalizeColorName(rawName) {
  if (!rawName) return rawName;
  const tokens = rawName.toLowerCase().split(/[^a-zà-ÿ]+/).filter(Boolean);

  for (const token of tokens) {
    if (BASE_COLOR_SET.has(token)) {
      return BASE_COLORS.find((b) => b.toLowerCase() === token);
    }
  }
  for (const token of tokens) {
    if (SEMANTIC_COLOR_MAP[token]) return SEMANTIC_COLOR_MAP[token];
  }
  console.warn(`[ai-lister] No color match for "${rawName}" — falling back to Title Case`);
  return titleCase(rawName);
}

// Apply normalization + dedup numbering to image-eligible dimensions in-place.
// MUST run AFTER buildVariantsStructure (reference linking) and BEFORE deriveColorImageMap.
//   - Color dim: normalize each option's value to a base color, save originalValue, dedup with " 2", " 3", …
//   - Design dim: title-case each option's value, save originalValue if changed
//   - Size / Light Color / other: untouched
function normalizeVariantNames(variants) {
  const dims = [];
  if (variants.primary) dims.push(variants.primary);
  for (const d of variants.secondary) dims.push(d);

  for (const dim of dims) {
    if (dim.type === "color") {
      const seenCounts = {};
      for (const opt of dim.options) {
        const original = opt.value;
        const base = normalizeColorName(original);
        seenCounts[base] = (seenCounts[base] || 0) + 1;
        const final = seenCounts[base] === 1 ? base : `${base} ${seenCounts[base]}`;
        opt.originalValue = original;
        opt.value = final;
      }
      console.log(`[ai-lister] Normalized Color "${dim.name}": ${dim.options.map((o) => `${o.originalValue} → ${o.value}`).join(", ")}`);
    } else if (dim.type === "design") {
      for (const opt of dim.options) {
        const original = opt.value;
        const titled = titleCase(original);
        if (titled !== original) {
          opt.originalValue = original;
          opt.value = titled;
        }
      }
    }
    // size, light_color, other: leave untouched
  }
}

// Clean Shopify CDN URLs (template placeholders, size suffixes).
function cleanShopifyUrl(src) {
  if (!src) return src;
  src = src.replace(/\{width\}x/g, "1200x");
  src = src.replace(/_\d+x\d*\.(jpg|jpeg|png|webp)/i, ".$1");
  return src;
}

// For one option value, find the reference image via variant→image links.
// Strategy: collect all variants where this option matches, group by image_id, pick dominant.
function findOptionReference(optIdx, value, allOptions, allVariants, variantToImgId, imgSrcById, voltageOptionIndices) {
  const matching = allVariants.filter((v) => v[`option${optIdx + 1}`] === value);
  if (matching.length === 0) return null;

  const hits = matching
    .map((v) => ({ variant: v, imgId: variantToImgId[v.id] || v.featured_image?.id || null }))
    .filter((h) => h.imgId);
  if (hits.length === 0) return null;

  const counts = {};
  for (const h of hits) counts[h.imgId] = (counts[h.imgId] || 0) + 1;
  const dominantImgId = Object.entries(counts).sort((a, b) => b[1] - a[1])[0][0];
  const sampleVariant = hits.find((h) => String(h.imgId) === String(dominantImgId)).variant;

  const referenceImage = imgSrcById[dominantImgId] || cleanShopifyUrl(sampleVariant.featured_image?.src);
  if (!referenceImage) return null;

  // Build a traceability label from all non-voltage option values of the sampled variant.
  // Solo match (only the matched dim, e.g. just "Wood") → null.
  // Combination match (multiple dims, e.g. "White Light (5000K) / Wood") → joined label.
  const labelParts = [];
  for (let i = 0; i < allOptions.length; i++) {
    if (voltageOptionIndices.has(i)) continue;
    const v = sampleVariant[`option${i + 1}`];
    if (v) labelParts.push(v);
  }
  const sourceCombinationLabel = labelParts.length > 1 ? labelParts.join(" / ") : null;

  console.log(`[ai-lister] findOptionReference: "${value}" → imgId=${dominantImgId}, url=${referenceImage.substring(0, 80)}...`);

  return { referenceImage, sourceCombinationLabel };
}

// Build the new variants structure: { primary: <Color dim or null>, secondary: [<other dims>] }.
// Voltage/plug dimensions are dropped entirely. Each image-eligible option carries its referenceImage + generateAiImages flag.
function buildVariantsStructure(rawOptions, rawVariants, imgSrcById, variantToImgId) {
  const voltageOptionIndices = new Set();
  for (let i = 0; i < rawOptions.length; i++) {
    if (isVoltageDimension(rawOptions[i].name)) {
      voltageOptionIndices.add(i);
      console.log(`[ai-lister] Skipped voltage dimension: ${rawOptions[i].name}`);
    }
  }

  let primary = null;
  const secondary = [];

  for (let i = 0; i < rawOptions.length; i++) {
    if (voltageOptionIndices.has(i)) continue;
    const opt = rawOptions[i];
    const classification = classifyDimension(opt);

    const dimensionData = {
      name: opt.name,
      type: classification.type,
      imageEligible: classification.imageEligible,
      options: [],
    };

    for (const value of (opt.values || [])) {
      if (classification.imageEligible) {
        const ref = findOptionReference(i, value, rawOptions, rawVariants, variantToImgId, imgSrcById, voltageOptionIndices);
        dimensionData.options.push({
          value,
          referenceImage: ref?.referenceImage || null,
          generateAiImages: !!ref?.referenceImage,
          sourceCombinationLabel: ref?.sourceCombinationLabel || null,
        });
      } else {
        dimensionData.options.push({ value });
      }
    }

    // First Color dimension becomes primary; everything else (incl. extra Color dims) goes to secondary in source order.
    if (classification.type === "color" && primary === null) {
      primary = dimensionData;
    } else {
      secondary.push(dimensionData);
    }
  }

  return { primary, secondary };
}

// Backward-compat: derive flat colorImageMap from the new structure (used by server.js to download references).
function deriveColorImageMap(variants) {
  const map = {};
  const dims = [];
  if (variants.primary && variants.primary.imageEligible) dims.push(variants.primary);
  for (const d of variants.secondary) if (d.imageEligible) dims.push(d);
  for (const dim of dims) {
    for (const opt of dim.options) {
      if (opt.referenceImage && !map[opt.value]) {
        map[opt.value] = opt.referenceImage;
      }
    }
  }
  return map;
}

// ============================================================================
// Main scrape function
// ============================================================================

export async function scrapeProduct(url, onStatus, signal) {
  const status = onStatus || (() => {});

  status("launching_browser");
  const browser = await chromium.launch({
    headless: true,
    timeout: 30000,
    args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage"]
  });
  // Force-close the browser the moment the operator presses Stop —
  // any in-flight page.goto / page.evaluate rejects, and we bubble
  // an AbortError up through the finally that the pipeline treats as
  // cancellation.
  const onAbort = () => { browser.close().catch(() => {}); };
  if (signal) signal.addEventListener("abort", onAbort, { once: true });
  const context = await browser.newContext({
    userAgent:
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
  });
  const page = await context.newPage();

  try {
    status("loading_page");
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 60000 });

    // Scroll briefly to trigger lazy-loaded content (2 quick scrolls only)
    await page.evaluate(async () => {
      for (let i = 0; i < 2; i++) {
        window.scrollBy(0, window.innerHeight);
        await new Promise((r) => setTimeout(r, 200));
      }
      window.scrollTo(0, 0);
    });
    await page.waitForTimeout(300);

    const originalUrl = page.url();
    const productTitle = await page.title();
    console.log(`[ai-lister] Product title: ${productTitle}`);
    console.log(`[ai-lister] Current URL: ${originalUrl}`);

    const getMainImageUrl = () => page.evaluate(() => {
      const NOISE_SELECTORS = [
        '[class*="related"]', '[id*="related"]',
        '[class*="recommend"]', '[id*="recommend"]',
        '[class*="recently-viewed"]', '[id*="recently-viewed"]',
        '[class*="you-may"]', '[class*="similar"]',
        '[class*="upsell"]', '[class*="cross-sell"]',
      ];
      const noiseImgs = new Set();
      NOISE_SELECTORS.forEach((sel) => {
        document.querySelectorAll(sel).forEach((section) => {
          section.querySelectorAll("img").forEach((img) => noiseImgs.add(img));
        });
      });
      const isUsable = (img) => {
        if (noiseImgs.has(img)) return false;
        const src = img.src || img.dataset.src || img.dataset.lazySrc || "";
        if (!src || src.includes("svg") || src.includes("icon") || src.includes("logo") || src.includes("placeholder")) return false;
        return (img.naturalWidth || img.getBoundingClientRect().width) >= 300;
      };
      const PRODUCT_SELECTORS = [
        ".product__media img", ".product-single__photo img",
        ".product-featured-image img", ".product__photo img",
        "[data-product-featured-image]",
        "[class*='product-media'] img", "[class*='product-gallery'] img",
        "[class*='product-image'] img", "[class*='product__image'] img",
        "main .product img", "main img", "article img",
        "[data-product] img", ".product img",
      ];
      for (const sel of PRODUCT_SELECTORS) {
        for (const img of document.querySelectorAll(sel)) {
          if (isUsable(img)) return img.src || img.dataset.src || img.dataset.lazySrc;
        }
      }
      return null;
    });

    const mainImageUrl = await getMainImageUrl();
    console.log(`[ai-lister] Main product image URL: ${mainImageUrl || "(not found)"}`);

    status("discovering_variants");

    let variantsStructure = { primary: null, secondary: [] };
    let colorImageMap = {};

    // -------- Strategy 1: Shopify product JSON API --------
    const jsonUrl = originalUrl.replace(/\?.*$/, "").replace(/\/$/, "") + ".json";
    const shopifyProduct = await page.evaluate(async (jsonUrl) => {
      try {
        const res = await fetch(jsonUrl, { headers: { Accept: "application/json" } });
        if (res.ok) {
          const data = await res.json();
          return data.product || null;
        }
      } catch {}
      return null;
    }, jsonUrl);

    if (shopifyProduct) {
      const rawVariants = shopifyProduct.variants || [];
      const rawImages = shopifyProduct.images || [];
      const rawOptions = shopifyProduct.options || [];

      console.log(`[ai-lister] Strategy 1: ${rawVariants.length} variants, ${rawImages.length} images, ${rawOptions.length} options`);
      for (const opt of rawOptions) {
        console.log(`[ai-lister] Option: ${opt.name} — values: ${(opt.values || []).join(", ")}`);
      }

      const imgSrcById = {};
      for (const img of rawImages) imgSrcById[img.id] = cleanShopifyUrl(img.src);

      const variantToImgId = {};
      for (const img of rawImages) {
        for (const vid of (img.variant_ids || [])) variantToImgId[vid] = img.id;
      }

      variantsStructure = buildVariantsStructure(rawOptions, rawVariants, imgSrcById, variantToImgId);
      // Normalize names AFTER reference linking (so combo-swatch matching used original strings)
      normalizeVariantNames(variantsStructure);
      colorImageMap = deriveColorImageMap(variantsStructure);

      const eligibleNames = Object.keys(colorImageMap);
      console.log(`[ai-lister] Strategy 1 result: ${eligibleNames.length} image-eligible options with reference: ${eligibleNames.join(", ") || "(none)"}`);
    }

    // -------- Strategy 2: product JSON embedded in <script> tags --------
    if (!variantsStructure.primary && variantsStructure.secondary.length === 0) {
      const scriptProduct = await page.evaluate(() => {
        for (const script of document.querySelectorAll('script[type="application/json"]')) {
          try {
            const d = JSON.parse(script.textContent);
            if (d?.variants) return d;
            if (d?.product?.variants) return d.product;
          } catch {}
        }
        for (const script of document.querySelectorAll("script:not([src])")) {
          const m = script.textContent.match(/\{[^{}]*"variants"\s*:\s*\[[\s\S]{10,5000}\]/);
          if (m) { try { return JSON.parse(m[0]); } catch {} }
        }
        return null;
      });

      if (scriptProduct) {
        const rawVariants = scriptProduct.variants || [];
        const rawImages = scriptProduct.images || [];
        const rawOptions = scriptProduct.options || [];
        const imgSrcById = {};
        for (const img of rawImages) imgSrcById[img.id] = cleanShopifyUrl(img.src);
        const variantToImgId = {};
        for (const img of rawImages) {
          for (const vid of (img.variant_ids || [])) variantToImgId[vid] = img.id;
        }
        variantsStructure = buildVariantsStructure(rawOptions, rawVariants, imgSrcById, variantToImgId);
        normalizeVariantNames(variantsStructure);
        colorImageMap = deriveColorImageMap(variantsStructure);
        const eligibleNames = Object.keys(colorImageMap);
        console.log(`[ai-lister] Strategy 2 result: ${eligibleNames.length} image-eligible options with reference: ${eligibleNames.join(", ") || "(none)"}`);
      }
    }

    // -------- Strategy 3: thumbnail gallery (no option metadata available) --------
    if (!variantsStructure.primary && variantsStructure.secondary.length === 0) {
      const thumbnails = await page.evaluate(() => {
        const noiseEls = new Set();
        ['[class*="related"]','[id*="related"]','[class*="recommend"]','[class*="recently-viewed"]']
          .forEach((sel) => document.querySelectorAll(sel).forEach((el) => noiseEls.add(el)));
        const isInNoise = (el) => { let p = el.parentElement; while (p) { if (noiseEls.has(p)) return true; p = p.parentElement; } return false; };
        const found = [];
        for (const sel of ['[class*="thumbnail"] img','[class*="thumb"] img','.product-thumbnails img','.product__thumbs img','[class*="product-gallery"] img']) {
          for (const img of document.querySelectorAll(sel)) {
            if (isInNoise(img)) continue;
            const src = img.src || img.dataset.src || "";
            if (src && !src.includes("svg") && !src.includes("icon")) found.push({ src, alt: img.alt || "" });
          }
          if (found.length >= 8) break;
        }
        return found;
      });

      if (thumbnails.length > 0) {
        console.log(`[ai-lister] Strategy 3: ${thumbnails.length} thumbnails from gallery`);
        const seen = new Set();
        const primaryOptions = [];
        for (let i = 0; i < thumbnails.length; i++) {
          const t = thumbnails[i];
          const name = t.alt && t.alt.length < 50 && !isLightColor(t.alt) ? t.alt : `variant-${i + 1}`;
          if (seen.has(name)) continue;
          seen.add(name);
          primaryOptions.push({
            value: name,
            referenceImage: t.src,
            generateAiImages: true,
            sourceCombinationLabel: null,
          });
        }
        if (primaryOptions.length > 0) {
          variantsStructure = {
            primary: { name: "Color", type: "color", imageEligible: true, options: primaryOptions },
            secondary: [],
          };
          normalizeVariantNames(variantsStructure);
          colorImageMap = deriveColorImageMap(variantsStructure);
        }
      }
    }

    // -------- Final fallback: single reference for whole product --------
    if (Object.keys(colorImageMap).length === 0 && mainImageUrl) {
      colorImageMap["__default__"] = mainImageUrl;
      console.log(`[ai-lister] No variants found — using single reference image as __default__`);
    }

    console.log(`[ai-lister] Final image variants: ${Object.keys(colorImageMap).filter((k) => k !== "__default__").join(", ") || "(none — using default)"}`);

    // List of image-eligible variant names (for the Claude extraction hint)
    const filteredVariantColors = Object.keys(colorImageMap).filter((c) => c !== "__default__");

    // ----- HTML extraction for Claude (title, description, materials, etc.) -----
    const html = await page.content();
    let imageUrls = await page.evaluate(() => {
      return Array.from(document.querySelectorAll("img"))
        .map((img) => img.src || img.dataset.src || img.dataset.lazySrc)
        .filter(Boolean)
        .filter((src) => !src.includes("svg") && !src.includes("icon"));
    });

    // Deduplicate and prioritize high-value product images (Shopify CDN or files/products path)
    imageUrls = [...new Set(imageUrls)];
    const productPriorityUrls = imageUrls.filter((src) => 
      src.includes("/products/") || 
      src.includes("/files/") || 
      src.includes("cdn.shopify") ||
      src.includes("/cdn/")
    );
    const fallbackUrls = imageUrls.filter((src) => 
      !src.includes("/products/") && 
      !src.includes("/files/") && 
      !src.includes("cdn.shopify") &&
      !src.includes("/cdn/")
    );
    
    // Combine and limit to 20 URLs max
    imageUrls = [...productPriorityUrls, ...fallbackUrls].slice(0, 20);

    status("extracting_data");

    const trimmedHtml = html
      .replace(/<script[\s\S]*?<\/script>/gi, "")
      .replace(/<style[\s\S]*?<\/style>/gi, "")
      .replace(/<nav[\s\S]*?<\/nav>/gi, "")
      .replace(/<footer[\s\S]*?<\/footer>/gi, "")
      .replace(/<header[\s\S]*?<\/header>/gi, "")
      .replace(/<!--[\s\S]*?-->/g, "")
      .replace(/\s{2,}/g, " ")
      .substring(0, 12000);

    let response;
    let lastError = null;
    const maxTextRetries = 3;
    const textModels = ["claude-sonnet-4-6"];
    
    for (let attempt = 1; attempt <= maxTextRetries; attempt++) {
      for (const model of textModels) {
        try {
          console.log(`[ai-lister:scraper] Data extraction attempt ${attempt}/${maxTextRetries} using model ${model}...`);
          response = await generateText({
            model,
            maxTokens: 3000,
            systemInstruction: EXTRACTION_PROMPT,
            responseMimeType: "application/json",
            prompt: `Extract product data from this lamp page.\n\nURL: ${url}\n\nDETECTED IMAGE VARIANTS (each represents a unique product image — could be color, size, design, finish, or any combination joined by "/"). Include ALL of these in the colors array as the "name" field exactly as listed; "hex" is optional and only relevant when the name represents a color. Exclude any light-temperature values like 'Warm White' or 'Cold White':\n${filteredVariantColors.length > 0 ? filteredVariantColors.join("\n") : "(none detected — extract from HTML)"}\n\nHTML:\n${trimmedHtml}\n\nImage URLs:\n${imageUrls.join("\n")}`
          });
          break; // Succeeded! Break the model loop
        } catch (err) {
          lastError = err;
          console.warn(`[ai-lister:scraper] Extraction failed on model ${model}: ${err.message}`);
        }
      }
      if (response) break; // Break the attempt loop if succeeded
      if (attempt < maxTextRetries) {
        console.log(`[ai-lister:scraper] Retrying extraction in 1 second...`);
        await new Promise((r) => setTimeout(r, 1000));
      }
    }

    if (!response) {
      throw lastError || new Error("Failed to extract product data from webpage after multiple retries");
    }

    const text = response.text;
    let productData;

    try {
      productData = JSON.parse(text);
    } catch (parseErr) {
      console.warn(`[ai-lister:scraper] JSON parse failed, attempting repair. Error: ${parseErr.message}`);
      
      // Robust JSON repair for truncation
      const repaired = repairTruncatedJson(text);
      try {
        productData = JSON.parse(repaired);
        console.log("[ai-lister:scraper] JSON repaired successfully");
      } catch (repairErr) {
        console.error("[ai-lister:scraper] Repair failed. Text:", text.slice(0, 300));
        throw new Error(`Claude extraction returned malformed JSON even after repair attempt: ${repairErr.message}`);
      }
    }
    productData.source_url = url;
    productData.main_image_url = mainImageUrl;
    productData.colorImageMap = colorImageMap;
    productData.variants = variantsStructure;

    status("scrape_complete");
    return productData;
  } finally {
    if (signal) signal.removeEventListener?.("abort", onAbort);
    try { await browser.close(); } catch { /* already closed by abort */ }
  }
}

/**
 * Attempts to close truncated JSON strings, objects, and arrays.
 */
function repairTruncatedJson(json) {
  let repaired = json.trim();
  
  // 1. Close open strings
  const quoteCount = (repaired.match(/"/g) || []).length;
  if (quoteCount % 2 !== 0) {
    repaired += '"';
  }

  // 2. Add missing closing braces/brackets
  const stack = [];
  for (let i = 0; i < repaired.length; i++) {
    if (repaired[i] === '{') stack.push('}');
    else if (repaired[i] === '[') stack.push(']');
    else if (repaired[i] === '}') stack.pop();
    else if (repaired[i] === ']') stack.pop();
  }
  
  while (stack.length > 0) {
    repaired += stack.pop();
  }
  
  return repaired;
}
