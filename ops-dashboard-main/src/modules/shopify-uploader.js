import { readFile } from 'node:fs/promises';
import { request } from 'undici';

import { getAccessToken } from './shopify-auth.js';
import {
  isColorOption,
  isSizeOption,
  applySizeMapping,
  generateSku,
  detectAudience,
  detectGoogleCategory,
  buildAltText,
} from './normalizer.js';
import { roundToPsychPrice } from '../utils/priceRounding.js';
import { resolveCollectionHandles } from './collection-resolver.js';
import { resolveProductType } from './type-detector.js';
import { translateVariantData } from './variant-translator.js';

const API_VERSION = '2026-04';
const IMAGE_UPLOAD_DELAY_MS = 500;

export async function uploadDraftProduct({ storeConfig, product, localImages, seo, onUsage }) {
  validateConfig(storeConfig);

  const { token, shopUrl } = await getAccessToken({
    envPrefix: storeConfig.envPrefix,
    storeSlug: storeConfig.slug,
  });

  const plan = await buildUploadPlan(product, localImages, storeConfig, seo, onUsage);

  const created = await callShopify({
    shopUrl,
    token,
    method: 'POST',
    path: `/admin/api/${API_VERSION}/products.json`,
    body: { product: plan.productPayload },
    storeSlug: storeConfig.slug,
  });
  const newProduct = created.product;

  const categorySet = await setProductCategory({
    shopUrl, token, storeSlug: storeConfig.slug,
    productId: newProduct.id, category: plan.googleCategory,
  });

  const collectionsAdded = await addProductToCollections({
    shopUrl, token, storeSlug: storeConfig.slug,
    productId: newProduct.id, handles: plan.collectionHandles,
  });

  const altTexts = [];
  const uploadedImagesByColor = new Map();
  const uploadedImagesInOrder = [];
  await uploadImages({
    shopUrl,
    token,
    storeSlug: storeConfig.slug,
    newProduct,
    plan,
    altTexts,
    uploadedImagesByColor,
    uploadedImagesInOrder,
  });

  const variantImageLinks = await linkVariantImages({
    shopUrl, token, storeSlug: storeConfig.slug,
    newProduct, plan, uploadedImagesByColor,
  });

  const descriptionImageInserted = await updateDescriptionWithImage({
    shopUrl, token, storeSlug: storeConfig.slug,
    productId: newProduct.id, productTitle: newProduct.title,
    bodyHtml: plan.productPayload.body_html,
    plan, uploadedImagesInOrder,
  });

  logProductSummary({
    product, plan, localImages, altTexts, categorySet, collectionsAdded,
    variantImageLinks, descriptionImageInserted,
  });

  return {
    productId: newProduct.id,
    handle: newProduct.handle,
    adminUrl: `https://${shopUrl}/admin/products/${newProduct.id}`,
  };
}

function validateConfig(cfg) {
  if (!cfg || typeof cfg !== 'object') throw new Error('storeConfig is missing');
  if (!cfg.slug) throw new Error('storeConfig.slug is required');
  if (!cfg.envPrefix) {
    throw new Error(
      `Store '${cfg.slug}' has no envPrefix in config.json. ` +
        `Add e.g. "envPrefix": "SHOPIFY_STORE_1" so the uploader knows which env vars to read.`,
    );
  }
  if (!cfg.name) {
    throw new Error(
      `Store '${cfg.slug}' has no "name" in config.json. The store name is used as the Shopify vendor.`,
    );
  }
}

// Build the full upload plan: translated options, normalized colors, generated
// SKUs, image groupings by color, resolved collection handles, and the product
// create payload. Async because collection resolution may make an AI call.
export async function buildUploadPlan(product, localImages, storeConfig, seo, onUsage) {
  const language = storeConfig.language || 'nl';
  const skuPrefix = storeConfig.skuPrefix || 'XX';
  const markupPercent = Number(storeConfig.priceMarkupPercent) || 0;
  const factor = 1 + markupPercent / 100;
  const roundingEnabled = storeConfig.priceRounding?.enabled !== false;
  const strategy = storeConfig.priceRounding?.strategy || 'psych_x4_x9_95';

  // Pricing pipeline: competitor price → markup → rounding (if enabled).
  // priceForShopify is what we send per variant; the headline chain (using
  // the product's base price) is captured in plan.pricing for the log.
  const priceForShopify = (rawPrice) => {
    if (!Number.isFinite(rawPrice)) return null;
    const afterMarkup = rawPrice * factor;
    if (!roundingEnabled) return Number(afterMarkup.toFixed(2));
    return applyPriceStrategy(afterMarkup, strategy);
  };
  const adjust = priceForShopify;

  // Build the raw {sourceName: [sourceValues]} object the variant
  // translator expects, then ask Claude to translate every label and
  // value into the store's output language in one call. The result is
  // cached in-memory keyed on (rawOptions, language) so the same
  // colour palette repeated across many product pages costs nothing
  // after the first hit. On any failure path the translator returns
  // the raw input — translation is a quality enhancement, never a
  // correctness gate.
  const rawOptionsObject = {};
  const rawSourceValues = []; // by axis index, for variant-level lookup
  for (const o of product.options || []) {
    const vals = Array.isArray(o.values) ? [...o.values] : [];
    rawOptionsObject[o.name] = vals;
    rawSourceValues.push(vals);
  }
  const translated = await translateVariantData(rawOptionsObject, language, { onUsage });
  const translatedKeys = Object.keys(translated);
  const translatedValues = Object.values(translated);

  const options = (product.options || []).map((o, idx) => ({
    originalName: o.name,
    name: translatedKeys[idx] || o.name,
    values: translatedValues[idx] ? [...translatedValues[idx]] : [...rawSourceValues[idx]],
  }));

  // Locale-independent: detect the colour axis by the source name so
  // the colour-specific dedup numbering and image linking kick in
  // regardless of whether the source is English ("Color"), Dutch
  // ("Kleur"), German ("Farbe"), French ("Couleur"), or Italian
  // ("Colore") — and regardless of the store's output language.
  const colorIdx = options.findIndex((o) => isColorOption(o.originalName));

  // Count-based dedup for the colour axis. The translator already
  // produced full-string translations (e.g. "Bianco Sporco" → "Gebroken
  // Wit"), so two distinct shades stay distinct; we only number
  // collisions when two source values land on the same translated
  // string (e.g. "Black" + "Schwarz" both → "Zwart" → "Zwart 2").
  let colorMapByOriginal = null;
  const colorMappingsApplied = []; // for log line
  if (colorIdx >= 0) {
    const sourceVals = rawSourceValues[colorIdx];
    const translVals = options[colorIdx].values;
    const counts = new Map();
    const items = sourceVals.map((sv, i) => {
      const tv = translVals[i] != null ? translVals[i] : sv;
      const seen = counts.get(tv) || 0;
      counts.set(tv, seen + 1);
      const normalizedValue = seen === 0 ? tv : `${tv} ${seen + 1}`;
      return { originalValue: sv, normalizedValue, baseColor: tv };
    });
    options[colorIdx].values = items.map((it) => it.normalizedValue);
    colorMapByOriginal = new Map(items.map((it) => [it.originalValue, it]));
    for (const it of items) {
      if (it.originalValue !== it.normalizedValue) {
        colorMappingsApplied.push(`${it.originalValue}→${it.normalizedValue}`);
      }
    }
  }

  // Same idea for the size axis. The mapping comes from storeConfig.sizing
  // (e.g. Luna Mae's UK/AU "10 (M)" format); when omitted, sizes pass
  // through unchanged (Refined behaviour).
  const sizeIdx = options.findIndex((o) => isSizeOption(o.originalName));
  let sizeMapByOriginal = null;
  const sizeMappingsApplied = [];
  const sizingConfig = storeConfig.sizing;
  if (sizeIdx >= 0 && sizingConfig?.mapping) {
    const mappedValues = options[sizeIdx].values.map((raw) => ({
      originalValue: raw,
      normalizedValue: applySizeMapping(raw, sizingConfig.mapping),
    }));
    options[sizeIdx].values = mappedValues.map((m) => m.normalizedValue);
    sizeMapByOriginal = new Map(
      mappedValues.map((m) => [m.originalValue, m.normalizedValue]),
    );
    for (const m of mappedValues) {
      if (m.originalValue !== m.normalizedValue) {
        sizeMappingsApplied.push(`${m.originalValue}→${m.normalizedValue}`);
      }
    }
  }

  // One-line log per axis that actually changed something. Helps eyeball
  // multilingual scrapes (Farbe → Colour, Weiß → White) and sizing rewrites.
  for (const opt of options) {
    if (opt.originalName !== opt.name || (isColorOption(opt.originalName) && colorMappingsApplied.length)) {
      const valueLog =
        isColorOption(opt.originalName) && colorMappingsApplied.length
          ? `, values: ${colorMappingsApplied.join(', ')}`
          : '';
      console.log(
        `[variant-normalizer] ${storeConfig.slug}: '${opt.originalName}' → '${opt.name}'${valueLog}`,
      );
    }
  }
  if (sizeMappingsApplied.length) {
    console.log(
      `[sizing] ${storeConfig.slug}: applied ${sizingConfig.format || 'mapping'}: ${sizeMappingsApplied.join(', ')}`,
    );
  }

  const variantPlans = (product.variants || []).map((v) => {
    const optionValues = {};
    let normalizedColor = null;
    let originalColor = null;
    options.forEach((opt, idx) => {
      const raw = v.optionValues?.[opt.originalName];
      if (raw == null) return;
      let value = raw;
      if (idx === colorIdx && colorMapByOriginal) {
        const norm = colorMapByOriginal.get(raw);
        if (norm) {
          value = norm.normalizedValue;
          normalizedColor = norm.normalizedValue;
          originalColor = norm.originalValue;
        }
      } else if (idx === sizeIdx && sizeMapByOriginal) {
        const mapped = sizeMapByOriginal.get(raw);
        if (mapped) value = mapped;
      }
      optionValues[opt.name] = value;
    });
    return {
      sourceVariantId: v.id ?? null,
      optionValues,
      price: adjust(v.price) ?? adjust(product.price) ?? 0,
      sku: generateSku(skuPrefix),
      normalizedColor,
      originalColor,
    };
  });

  // Default-variant for option-less products.
  const productLevelSku =
    variantPlans.length === 0 ? generateSku(skuPrefix) : null;

  const audience = resolveAudience(storeConfig, product);
  const typeResult = await resolveProductType({
    product,
    language,
    storeSlug: storeConfig.slug,
    onUsage,
  });
  const shortType = typeResult.displayName;
  const googleCategory = detectGoogleCategory(product.title);
  const collectionHandles = await resolveCollectionHandles({
    storeConfig,
    product,
    audience,
    productType: shortType,
    onUsage,
  });

  const variantsForApi =
    variantPlans.length === 0
      ? [
          {
            price: String(adjust(product.price) ?? 0),
            sku: productLevelSku,
          },
        ]
      : variantPlans.map((vp) => {
          const variant = { price: String(vp.price ?? 0), sku: vp.sku };
          options.forEach((o, idx) => {
            const val = vp.optionValues[o.name];
            if (val != null) variant[`option${idx + 1}`] = val;
          });
          return variant;
        });

  // Optionally inject the {{DESCRIPTION_IMAGE}} marker into body_html before
  // the product is created. The post-image-upload PUT replaces the marker
  // with a real <img> tag pointing at the Shopify CDN URL.
  const descriptionImageEnabled = !!storeConfig.descriptionImage?.enabled;
  let bodyHtml = product.descriptionHtml || '';
  let markerInserted = false;
  if (descriptionImageEnabled) {
    const injected = injectDescriptionMarker(bodyHtml);
    if (injected !== bodyHtml) {
      bodyHtml = injected;
      markerInserted = true;
    }
  }

  const productPayload = {
    title: product.title,
    body_html: bodyHtml,
    vendor: storeConfig.name,
    product_type: shortType || '',
    status: 'draft',
    options: options.length ? options.map((o) => ({ name: o.name })) : undefined,
    variants: variantsForApi,
  };
  if (seo?.metaDescription) {
    productPayload.metafields_global_description_tag = String(seo.metaDescription).slice(0, 320);
  }
  if (product.title) {
    productPayload.metafields_global_title_tag = String(product.title).slice(0, 70);
  }

  // Group local images by normalized color via source variant IDs.
  const sourceVariantIdToOriginalColor = new Map();
  if (colorIdx >= 0) {
    for (const v of product.variants || []) {
      const raw = v.optionValues?.[options[colorIdx].originalName];
      if (v.id != null && raw != null) sourceVariantIdToOriginalColor.set(v.id, raw);
    }
  }

  const imagesByNormalizedColor = new Map();
  const genericImages = [];
  for (const img of localImages || []) {
    const ids = Array.isArray(img.sourceVariantIds) ? img.sourceVariantIds : [];
    if (ids.length === 0 || !colorMapByOriginal) {
      genericImages.push(img);
      continue;
    }
    const colors = new Set();
    for (const sid of ids) {
      const original = sourceVariantIdToOriginalColor.get(sid);
      if (!original) continue;
      const norm = colorMapByOriginal.get(original);
      if (norm) colors.add(norm.normalizedValue);
    }
    if (colors.size === 0) {
      genericImages.push(img);
      continue;
    }
    // Attach to the first matched color in scrape order to avoid duplicate
    // uploads when one source image links to multiple variants of the same color.
    const firstColor = colors.values().next().value;
    if (!imagesByNormalizedColor.has(firstColor)) imagesByNormalizedColor.set(firstColor, []);
    imagesByNormalizedColor.get(firstColor).push(img);
  }

  // Headline pricing chain for logging: competitor → after-markup → final.
  const competitorPrice = Number.isFinite(product.price) ? product.price : null;
  const afterMarkupPrice =
    competitorPrice != null ? Number((competitorPrice * factor).toFixed(2)) : null;
  const finalPrice = competitorPrice != null ? priceForShopify(competitorPrice) : null;

  return {
    options,
    colorIdx,
    sizeIdx,
    variantPlans,
    productLevelSku,
    audience,
    language,
    shortType,
    googleCategory,
    collectionHandles,
    productPayload,
    imagesByNormalizedColor,
    genericImages,
    descriptionImage: {
      enabled: descriptionImageEnabled,
      markerInserted,
      imageIndex: storeConfig.descriptionImage?.imageIndex ?? 0,
    },
    pricing: {
      competitor: competitorPrice,
      afterMarkup: afterMarkupPrice,
      final: finalPrice,
      markupPercent,
      roundingEnabled,
      strategy,
    },
  };
}

// Insert the {{DESCRIPTION_IMAGE}} marker right before the second <h3> in the
// AI-generated description. The marker is the only literal we use that's
// guaranteed not to appear in regular product copy.
export function injectDescriptionMarker(html) {
  const positions = [];
  const re = /<h3[\s>]/gi;
  let m;
  while ((m = re.exec(html)) !== null) positions.push(m.index);
  if (positions.length < 2) return html; // fewer than 2 H3s — leave it alone
  const insertAt = positions[1];
  return html.slice(0, insertAt) + '{{DESCRIPTION_IMAGE}}\n' + html.slice(insertAt);
}

// Build the inline <img> tag that replaces the marker after the image is on
// the Shopify CDN. Inline styles per spec; alt is the AI-generated title
// with HTML special chars escaped.
export function buildDescriptionImgTag(cdnUrl, altText) {
  return (
    `<img src="${escapeHtmlAttr(cdnUrl)}" alt="${escapeHtmlAttr(altText)}" ` +
    `style="display:block; margin:1.5em auto; max-width:100%; height:auto;" />`
  );
}

function escapeHtmlAttr(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

// Resolve the audience the product belongs to. When the store is single-gender
// (skipDetection: true), we always use the configured default — handy for
// stores like Luna Mae where every product is for women regardless of what
// the source page says.
export function resolveAudience(storeConfig, product) {
  const cfg = storeConfig?.audience;
  if (cfg && cfg.skipDetection) return cfg.default || null;
  const detected =
    detectAudience(product.title) ||
    detectAudience(product.descriptionHtml);
  if (detected) return detected;
  return cfg?.default || null;
}

function applyPriceStrategy(price, strategy) {
  if (strategy === 'psych_x4_x9_95') return roundToPsychPrice(price);
  console.warn(
    `[uploader] Unknown priceRounding.strategy '${strategy}' — sending raw post-markup price.`,
  );
  return Number(price.toFixed(2));
}


async function uploadImages({
  shopUrl, token, storeSlug, newProduct, plan, altTexts,
  uploadedImagesByColor, uploadedImagesInOrder,
}) {
  const { options, colorIdx, audience, language, imagesByNormalizedColor, genericImages } = plan;
  const titleLower = String(newProduct.title || '').toLowerCase();
  const fallbackColor =
    colorIdx >= 0 && options[colorIdx].values.length ? options[colorIdx].values[0] : null;

  // Build a lookup: normalized color value → list of new variant IDs with that color.
  const colorOptionPos = colorIdx >= 0 ? colorIdx + 1 : null;
  const newVariantIdsByColor = new Map();
  if (colorOptionPos != null) {
    for (const nv of newProduct.variants || []) {
      const c = nv[`option${colorOptionPos}`];
      if (!c) continue;
      if (!newVariantIdsByColor.has(c)) newVariantIdsByColor.set(c, []);
      newVariantIdsByColor.get(c).push(nv.id);
    }
  }

  // Generic images first — first one becomes the product hero.
  for (const img of genericImages) {
    const result = await postImage({
      shopUrl, token, storeSlug, productId: newProduct.id,
      img, variantIds: [], color: fallbackColor, titleLower, audience, language, altTexts,
    });
    if (result) uploadedImagesInOrder.push(result);
  }

  for (const [color, imgs] of imagesByNormalizedColor) {
    const variantIdsForColor = newVariantIdsByColor.get(color) || [];
    for (let i = 0; i < imgs.length; i++) {
      const img = imgs[i];
      const result = await postImage({
        shopUrl, token, storeSlug, productId: newProduct.id,
        img,
        variantIds: i === 0 ? variantIdsForColor : [],
        color,
        titleLower,
        audience,
        language,
        altTexts,
      });
      if (result) uploadedImagesInOrder.push(result);
      if (result && i === 0) {
        // First image of a color is the colour's hero — used for variant.image_id linking.
        if (!uploadedImagesByColor.has(color)) uploadedImagesByColor.set(color, []);
        uploadedImagesByColor.get(color).push(result);
      }
    }
  }
}

async function postImage({
  shopUrl, token, storeSlug, productId,
  img, variantIds, color, titleLower, audience, language, altTexts,
}) {
  const buf = await readFile(img.localPath);
  const alt = buildAltText({ title: titleLower, color, audience, language });
  altTexts.push(alt);

  const body = {
    image: {
      attachment: buf.toString('base64'),
      filename: img.filename,
      alt,
      ...(variantIds && variantIds.length ? { variant_ids: variantIds } : {}),
    },
  };
  const response = await callShopify({
    shopUrl,
    token,
    method: 'POST',
    path: `/admin/api/${API_VERSION}/products/${productId}/images.json`,
    body,
    storeSlug,
  });
  await sleep(IMAGE_UPLOAD_DELAY_MS);
  return response?.image || null;
}

// Bind each newly-created variant to its colour-hero image by setting
// variant.image_id. Shopify's image.variant_ids (set during the image POST)
// associates the image with the variant in the media list, but the storefront
// only shows a variant-specific image when variant.image_id is also set.
// Failures here are soft: we log a warning and move on so a single PUT error
// can't undo the rest of the upload.
async function linkVariantImages({
  shopUrl, token, storeSlug, newProduct, plan, uploadedImagesByColor,
}) {
  const colorOptionPos = plan.colorIdx >= 0 ? plan.colorIdx + 1 : null;
  if (colorOptionPos == null) return [];
  const linked = [];
  for (const variant of newProduct.variants || []) {
    const color = variant[`option${colorOptionPos}`];
    if (!color) continue;
    const imgs = uploadedImagesByColor.get(color);
    if (!imgs || imgs.length === 0) continue;
    const imageId = imgs[0].id;
    try {
      await callShopify({
        shopUrl, token, storeSlug,
        method: 'PUT',
        path: `/admin/api/${API_VERSION}/variants/${variant.id}.json`,
        body: { variant: { id: variant.id, image_id: imageId } },
      });
      linked.push({ variantId: variant.id, color, imageId });
      console.log(`[variant-images] Linked variant '${color}' (id ${variant.id}) to image_id ${imageId}`);
    } catch (err) {
      console.warn(
        `[variant-images] Failed to link variant ${variant.id} (${color}) to image_id ${imageId}: ${err.message}`,
      );
    }
  }
  return linked;
}

// If the store opted in via descriptionImage.enabled and the marker is
// present in body_html, replace it with an <img> tag that points at one of
// the just-uploaded images (imageIndex from store config; default 0 = first
// uploaded). Then PUT the new body_html. PUT is partial: other fields stay
// as Shopify created them.
async function updateDescriptionWithImage({
  shopUrl, token, storeSlug, productId, productTitle, bodyHtml, plan, uploadedImagesInOrder,
}) {
  if (!plan.descriptionImage?.enabled) return false;
  if (!plan.descriptionImage?.markerInserted) return false;
  if (!bodyHtml || !bodyHtml.includes('{{DESCRIPTION_IMAGE}}')) return false;
  if (!uploadedImagesInOrder || uploadedImagesInOrder.length === 0) return false;

  const idx = plan.descriptionImage.imageIndex ?? 0;
  const target = uploadedImagesInOrder[idx] || uploadedImagesInOrder[0];
  if (!target?.src) return false;

  const imgTag = buildDescriptionImgTag(target.src, productTitle);
  const newBody = bodyHtml.replace('{{DESCRIPTION_IMAGE}}', imgTag);

  try {
    await callShopify({
      shopUrl, token, storeSlug,
      method: 'PUT',
      path: `/admin/api/${API_VERSION}/products/${productId}.json`,
      body: { product: { id: productId, body_html: newBody } },
    });
    console.log(
      `[description-image] Inserted image at index ${idx} (Shopify CDN ${target.src})`,
    );
    return true;
  } catch (err) {
    console.warn(`[description-image] Failed to update body_html: ${err.message}`);
    return false;
  }
}

// Set the Shopify "Category" field via the REST product_category attribute
// (a Google-style hierarchical taxonomy string). Done in a separate PUT after
// product creation so an unrecognised string fails soft: the product still
// exists as a draft, only the category is missing.
async function setProductCategory({ shopUrl, token, storeSlug, productId, category }) {
  if (!category) return false;
  try {
    await callShopify({
      shopUrl, token, storeSlug,
      method: 'PUT',
      path: `/admin/api/${API_VERSION}/products/${productId}.json`,
      body: { product: { id: productId, product_category: category } },
    });
    return true;
  } catch (err) {
    console.warn(
      `[uploader] Could not set product_category to '${category}' on product ${productId}: ` +
        `${err.message}\n  → product was still created; check Shopify's accepted taxonomy strings ` +
        `(REST product_category) or set the Category manually in the admin.`,
    );
    return false;
  }
}

// Resolve a collection handle to an ID, distinguishing custom vs. smart
// collections, and add the product via the collects API. Custom collections
// accept manual adds; smart collections are rule-based and can't be joined
// via API — we log a hint so the operator knows to either retag the product
// or convert the collection. Cached per process to avoid repeated lookups
// inside one batch.
const collectionResolutionCache = new Map();

async function resolveCollection({ shopUrl, token, storeSlug, handle }) {
  const cacheKey = `${shopUrl}::${handle}`;
  if (collectionResolutionCache.has(cacheKey)) {
    return collectionResolutionCache.get(cacheKey);
  }

  let info = null;
  const params = `handle=${encodeURIComponent(handle)}&fields=id,handle,title`;
  try {
    const custom = await callShopify({
      shopUrl, token, storeSlug,
      method: 'GET',
      path: `/admin/api/${API_VERSION}/custom_collections.json?${params}`,
    });
    if (custom?.custom_collections?.length) {
      const c = custom.custom_collections[0];
      info = { id: c.id, handle: c.handle, title: c.title, kind: 'custom' };
    }
  } catch (err) {
    console.warn(`[uploader] Failed to look up custom_collections by handle '${handle}': ${err.message}`);
  }

  if (!info) {
    try {
      const smart = await callShopify({
        shopUrl, token, storeSlug,
        method: 'GET',
        path: `/admin/api/${API_VERSION}/smart_collections.json?${params}`,
      });
      if (smart?.smart_collections?.length) {
        const c = smart.smart_collections[0];
        info = { id: c.id, handle: c.handle, title: c.title, kind: 'smart' };
      }
    } catch (err) {
      console.warn(`[uploader] Failed to look up smart_collections by handle '${handle}': ${err.message}`);
    }
  }

  collectionResolutionCache.set(cacheKey, info);
  return info;
}

async function addProductToCollections({ shopUrl, token, storeSlug, productId, handles }) {
  const added = [];
  for (const handle of handles) {
    const info = await resolveCollection({ shopUrl, token, storeSlug, handle });
    if (!info) {
      console.warn(
        `[uploader] Collection handle '${handle}' not found in store '${storeSlug}'. ` +
          `Product was created without this collection — fix the handle in config.json or create the collection in Shopify.`,
      );
      continue;
    }
    if (info.kind === 'smart') {
      console.warn(
        `[uploader] Collection '${handle}' is a smart (rule-based) collection. ` +
          `Shopify auto-includes products via tag/attribute rules; the API can't add them directly. ` +
          `Make sure the product's tags match the collection's rules, or convert the collection to manual.`,
      );
      continue;
    }
    try {
      await callShopify({
        shopUrl, token, storeSlug,
        method: 'POST',
        path: `/admin/api/${API_VERSION}/collects.json`,
        body: { collect: { product_id: productId, collection_id: info.id } },
      });
      added.push(handle);
    } catch (err) {
      console.warn(`[uploader] Failed to add product to collection '${handle}': ${err.message}`);
    }
  }
  return added;
}

function logProductSummary({
  product, plan, localImages, altTexts, categorySet, collectionsAdded,
  variantImageLinks, descriptionImageInserted,
}) {
  const colors = [
    ...new Set(plan.variantPlans.map((v) => v.normalizedColor).filter(Boolean)),
  ];
  const originalColors = [
    ...new Set(plan.variantPlans.map((v) => v.originalColor).filter(Boolean)),
  ];
  const skus = plan.variantPlans.length
    ? plan.variantPlans.map((v) => v.sku).join(', ')
    : plan.productLevelSku || '(none)';
  const variantSummary = plan.variantPlans.length
    ? `${plan.variantPlans.length}` +
      (colors.length ? ` (${colors.join(', ')})` : '')
    : '0';
  const imageCount = (localImages || []).length;
  const altPreview = altTexts.slice(0, 2).map((s) => `"${s}"`).join(', ');

  const typeLabel = plan.shortType || '(none)';
  const categorySuffix = categorySet ? '' : ' [not applied]';
  const audienceLabel = plan.audience || 'onbekend';
  const collectionsLabel = `[${(collectionsAdded || []).join(', ')}]`;

  console.log(`[uploader] Product: ${product.title}`);
  console.log(`  Vendor: ${plan.productPayload.vendor}`);
  console.log(`  Type: ${typeLabel} (Category: ${plan.googleCategory}${categorySuffix})`);
  console.log(`  Doelgroep: ${audienceLabel}`);
  console.log(`  Collections: ${collectionsLabel}`);
  if (plan.pricing && Number.isFinite(plan.pricing.competitor)) {
    const p = plan.pricing;
    const parts = [`€${p.competitor.toFixed(2)}`];
    if (p.markupPercent > 0 && Number.isFinite(p.afterMarkup)) {
      parts.push(`€${p.afterMarkup.toFixed(2)}`);
    }
    parts.push(`€${(p.final ?? p.afterMarkup ?? p.competitor).toFixed(2)} (final)`);
    console.log(`  Price: ${parts.join(' → ')}`);
  }
  console.log(`  Variants: ${variantSummary}`);
  if (originalColors.length) {
    console.log(`    original colors: ${originalColors.join(', ')}`);
  }
  console.log(`  SKUs: ${skus}`);
  console.log(`  Images: ${imageCount} (alt-texts: [${altPreview}${altTexts.length > 2 ? ', ...' : ''}])`);
  if (variantImageLinks && variantImageLinks.length) {
    console.log(`  Variant→Image links: ${variantImageLinks.length}`);
  }
  if (plan.descriptionImage?.enabled) {
    console.log(`  Description image: ${descriptionImageInserted ? 'inserted' : 'not inserted'}`);
  }
}

async function callShopify({ shopUrl, token, method, path, body, storeSlug }) {
  const url = `https://${shopUrl}${path}`;
  let res;
  try {
    res = await request(url, {
      method,
      headers: {
        'X-Shopify-Access-Token': token,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch (err) {
    throw new Error(
      `Network error talking to Shopify for store '${storeSlug}': ${err.message}`,
    );
  }

  const text = await res.body.text();

  if (res.statusCode === 401 || res.statusCode === 403) {
    throw new Error(
      `Shopify rejected the access token for store '${storeSlug}' (HTTP ${res.statusCode}). ` +
        `The Client Credentials grant succeeded but the resulting token can't write products. ` +
        `Verify the custom app has the write_products scope, then restart the server to drop the cached token.`,
    );
  }
  if (res.statusCode === 404) {
    throw new Error(
      `Shopify returned 404 on ${method} ${path} for '${storeSlug}'. ` +
        `Check that ${storeSlug}'s *_URL env var is the *.myshopify.com domain.`,
    );
  }
  if (res.statusCode === 422) {
    throw new Error(
      `Shopify validation error (422) on ${method} ${path}: ${truncate(text, 800)}`,
    );
  }
  if (res.statusCode === 429) {
    throw new Error(
      `Shopify rate-limited (429) on ${method} ${path}. Increase SHOPIFY_DELAY_MS if this happens often.`,
    );
  }
  if (res.statusCode >= 400) {
    throw new Error(
      `Shopify API error (HTTP ${res.statusCode}) on ${method} ${path}: ${truncate(text, 800)}`,
    );
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new Error(
      `Shopify returned a non-JSON response on ${method} ${path}: ${truncate(text, 200)}`,
    );
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function truncate(s, n) {
  if (!s) return '';
  return s.length > n ? s.slice(0, n) + '…' : s;
}
