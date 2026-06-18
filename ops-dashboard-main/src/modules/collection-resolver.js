// Resolves which Shopify collection handles a product should join.
//
// Three modes (selected via storeConfig.collections.mode):
//
//   by_audience            — look up collections.mapping[audience] and
//                            return its array of handles. Static; no AI.
//                            Kept for backward compat.
//
//   ai_match               — fetch the store's full collection list (cached),
//                            filter out blacklisted titles, ask Claude to
//                            pick at most three matching handles given the
//                            detected product type and title. Used by Luna
//                            Mae and Clément Paris where the catalog is
//                            wide enough that hard-coding mappings would
//                            be brittle.
//
//   gender_plus_ai_match   — combine: gender handles from genderMapping
//                            (deterministic, based on detected audience)
//                            PLUS up to three AI-matched product-type
//                            handles. The AI is given a candidate list with
//                            the gender handles AND the blacklist removed,
//                            so it never re-suggests a gender collection
//                            and never picks a Sale/Bestsellers curation.
//                            Used by Refined Amsterdam and Viva Fashion.
//
// Every mode returns [] on any failure path; we never let a bad collection
// pick block the product upload.

import { generateText } from '../lib/gemini-wrapper.js';

import { fetchAvailableCollections } from './shopify-collections.js';

const AI_MAX_HANDLES = 3;

export async function resolveCollectionHandles({
  storeConfig,
  product,
  audience,
  productType,
  onUsage,
}) {
  const cfg = storeConfig?.collections;
  if (!cfg || !cfg.mode) return [];

  if (cfg.mode === 'by_audience') {
    return resolveByAudience(cfg.mapping || {}, audience);
  }
  if (cfg.mode === 'ai_match') {
    return await resolveByAiMatch({ storeConfig, product, productType, onUsage });
  }
  if (cfg.mode === 'gender_plus_ai_match') {
    return await resolveByGenderPlusAiMatch({
      storeConfig, product, audience, productType, onUsage,
    });
  }
  console.warn(
    `[collection-resolver] Unknown collections.mode '${cfg.mode}' for store '${storeConfig.slug}' — no collections assigned.`,
  );
  return [];
}

function resolveByAudience(mapping, audience) {
  if (!audience) return [];
  const v = mapping[audience];
  if (!v) return [];
  const list = Array.isArray(v) ? v : [v];
  return list.map((h) => String(h).trim()).filter(Boolean);
}

async function resolveByAiMatch({ storeConfig, product, productType, onUsage }) {
  const blacklist = new Set(
    (storeConfig.collections.blacklist || []).map((s) =>
      String(s).toLowerCase().trim(),
    ),
  );

  let collections;
  try {
    collections = await fetchAvailableCollections(storeConfig);
  } catch (err) {
    console.warn(
      `[collection-resolver] Could not load collections for '${storeConfig.slug}': ${err.message} — no AI match attempted.`,
    );
    return [];
  }
  const candidates = collections.filter(
    (c) => !blacklist.has(String(c.title || '').toLowerCase().trim()),
  );
  return await runAiMatch({
    candidates, product, productType, slug: storeConfig.slug, onUsage,
  });
}

async function resolveByGenderPlusAiMatch({
  storeConfig, product, audience, productType, onUsage,
}) {
  const cfg = storeConfig.collections;
  const slug = storeConfig.slug;
  const blacklist = new Set(
    (cfg.blacklist || []).map((s) => String(s).toLowerCase().trim()),
  );

  // Step 1 — gender handles from config. Empty if audience can't be
  // determined or the store doesn't map this audience.
  let genderHandles = [];
  if (audience && cfg.genderMapping?.[audience]) {
    const v = cfg.genderMapping[audience];
    genderHandles = (Array.isArray(v) ? v : [v])
      .map((h) => String(h).trim())
      .filter(Boolean);
    console.log(
      `[collections] Gender match: ${audience} → ${JSON.stringify(genderHandles)}`,
    );
  } else {
    console.warn(
      `[collections] No genderMapping for audience '${audience || 'unknown'}' in store '${slug}' — skipping gender step`,
    );
  }

  // Step 2 — AI match against (collections − genderHandles − blacklist).
  // Even if the store has no product-type collections yet (the typical
  // initial state), this returns [] without erroring so the gender step
  // alone still ships the product to the right Heren/Dames bucket.
  let aiHandles = [];
  let collections = null;
  try {
    collections = await fetchAvailableCollections(storeConfig);
  } catch (err) {
    console.warn(
      `[collection-resolver] Could not load collections for '${slug}': ${err.message} — skipping AI step.`,
    );
  }
  if (collections) {
    const genderSet = new Set(genderHandles);
    const candidates = collections.filter(
      (c) =>
        !genderSet.has(c.handle) &&
        !blacklist.has(String(c.title || '').toLowerCase().trim()),
    );
    aiHandles = await runAiMatch({ candidates, product, productType, slug, onUsage });
    console.log(
      `[collections] AI match (${candidates.length} candidates from Shopify, type=${productType || 'unknown'}): ${JSON.stringify(aiHandles)}`,
    );
  }

  // Step 3 — combine + dedupe. Order: gender first (always), then AI picks.
  // Both are already validated against the live Shopify list (gender via
  // config, AI via the candidate set), so no extra existence check needed.
  const combined = [...new Set([...genderHandles, ...aiHandles])];
  console.log(`[collections] Final: ${JSON.stringify(combined)}`);
  return combined;
}

// Shared AI matcher. Caller pre-filters the candidate list (so this
// function doesn't need to know about gender vs. blacklist semantics).
// Returns up to AI_MAX_HANDLES handles that exist in the candidate set.
async function runAiMatch({ candidates, product, productType, slug, onUsage }) {
  if (!process.env.GEMINI_API_KEY) {
    console.warn(
      `[collection-resolver] GEMINI_API_KEY missing — skipping AI match for '${slug}'.`,
    );
    return [];
  }
  if (!candidates || candidates.length === 0) return [];

  const list = candidates
    .map((c) => `${c.title} (handle: ${c.handle})`)
    .join(', ');

  const prompt = [
    'You are matching a fashion product to its appropriate Shopify product-type collections.',
    '',
    `Product type: ${productType || 'unknown'}`,
    `Product title: ${product?.title || 'unknown'}`,
    `Available collections (gender collections excluded): ${list}`,
    '',
    'Note: collection names may be in any language (English, French, Dutch,',
    'German, etc.). Match based on meaning, not just keyword overlap.',
    '',
    "Return ONLY a JSON array of collection HANDLES that match this product's PRODUCT TYPE.",
    'Examples of valid matches: dresses, tops, sweaters, jackets, pants, accessories.',
    'Do NOT match seasonal, sale, or curation collections.',
    'Match both main and sub-categories when applicable',
    '(e.g. a "Maxi Dress" matches both "Dresses" and "Maxi Dresses";',
    '"Robe longue" matches "Robes" and "Robes longues"; a "Cardigan"',
    'matches "Knitwear").',
    'Be conservative — when in doubt, exclude.',
    `Maximum ${AI_MAX_HANDLES} collections.`,
    'Return empty array [] if no good match exists.',
    '',
    'Example response: ["dresses", "maxi-dresses"]',
    'Example empty: []',
  ].join('\n');

  let response;
  try {
    response = await generateText({
      model: 'gemini-2.5-flash',
      maxTokens: 200,
      prompt: prompt
    });
  } catch (err) {
    console.warn(
      `[collection-resolver] Gemini request failed for '${slug}': ${err.message}`,
    );
    return [];
  }
  if (typeof onUsage === 'function' && response.usage) {
    try { onUsage(response.usage); } catch { /* never let metering break upload */ }
  }

  const text = (response.text || '').trim();

  let handles;
  try {
    const cleaned = text
      .replace(/^```(?:json)?\s*/i, '')
      .replace(/```\s*$/i, '')
      .trim();
    handles = JSON.parse(cleaned);
  } catch (err) {
    console.warn(
      `[collection-resolver] AI returned non-JSON for '${slug}': ${err.message}\n  raw: ${text.slice(0, 200)}`,
    );
    return [];
  }

  if (!Array.isArray(handles)) return [];

  // Only keep handles that genuinely exist in the candidate set; the AI
  // sometimes hallucinates a plausible-looking slug.
  const valid = new Set(candidates.map((c) => c.handle));
  return handles
    .map((h) => String(h).trim())
    .filter((h) => valid.has(h))
    .slice(0, AI_MAX_HANDLES);
}
