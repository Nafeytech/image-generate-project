// AI-driven translation of Shopify product-variant labels and values to a
// store's output language. Replaces the old hardcoded OPTION_NAME_MAP_*
// and COLOR_RULES_* tables, which couldn't keep up with multilingual
// source pages (Italian "Bianco Sporco" → Dutch "Gebroken Wit",
// "Wheat yellow" → "Tarwegeel", etc.).
//
// One Claude call per (rawOptions, language) combination, cached in
// memory for the lifetime of the process so the same colour palette
// repeated across many product pages costs nothing after the first hit.
//
// Failure modes (network, JSON parse, unexpected shape) all fall back
// to the raw input — translation is always a quality enhancement, never
// a correctness gate, so a transient API hiccup must not block uploads.

import { generateText } from '../lib/gemini-wrapper.js';

const LANG_LABEL = {
  en: 'English',
  nl: 'Dutch',
  fr: 'French',
};

// Process-level cache. Key = JSON.stringify(rawOptions) + '|' + language.
const cache = new Map();

export async function translateVariantData(rawOptions, language = 'en', { onUsage } = {}) {
  if (!rawOptions || typeof rawOptions !== 'object' || Array.isArray(rawOptions)) {
    return rawOptions;
  }
  const inputKeys = Object.keys(rawOptions);
  if (inputKeys.length === 0) return rawOptions;

  const cacheKey = JSON.stringify(rawOptions) + '|' + language;
  if (cache.has(cacheKey)) return cache.get(cacheKey);

  if (!process.env.ANTHROPIC_API_KEY) {
    console.warn(
      '[variant-translator] ANTHROPIC_API_KEY missing — passing variant data through untranslated',
    );
    return rawOptions;
  }

  const langLabel = LANG_LABEL[language] || LANG_LABEL.en;
  const prompt = [
    `Translate these fashion product variant labels and values to ${langLabel}.`,
    '',
    'Input:',
    JSON.stringify(rawOptions, null, 2),
    '',
    'Rules:',
    `- Translate the option-name (key) to the standard fashion term in ${langLabel} (e.g. "Color"/"Colore"/"Couleur" → use the ${langLabel} term)`,
    `- Translate each value to the standard ${langLabel} fashion term`,
    '- Size codes (S, M, L, XL, 2XL, XXS, etc) stay unchanged',
    '- Numeric sizes (8, 10, 12, 36, 38) stay unchanged',
    '- Use common, expected fashion vocabulary (not literal dictionary translations)',
    '- Multi-word colors stay as multi-word (e.g. "Bianco Sporco" → "Gebroken Wit", not just "Wit")',
    '- Preserve the original order of values',
    '',
    'Return ONLY valid JSON in the same structure as the input. No comments, no explanation.',
  ].join('\n');

  let response;
  try {
    response = await generateText({
      model: 'gemini-2.5-flash',
      maxTokens: 800,
      prompt: prompt
    });
  } catch (err) {
    console.warn(
      `[variant-translator] Gemini request failed: ${err.message} — passing variant data through untranslated`,
    );
    return rawOptions;
  }

  if (typeof onUsage === 'function' && response.usage) {
    try { onUsage(response.usage); } catch { /* meter must never break flow */ }
  }

  const text = (response.text || '').trim();

  let parsed;
  try {
    const cleaned = text.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '').trim();
    parsed = JSON.parse(cleaned);
  } catch (err) {
    console.warn(
      `[variant-translator] AI returned non-JSON (${err.message}) — passing variant data through untranslated`,
    );
    return rawOptions;
  }

  // Validate shape: object, same key count, every value is an array of the
  // same length as the corresponding input array (matched by position).
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    console.warn('[variant-translator] AI output is not an object — passing through untranslated');
    return rawOptions;
  }
  const outputKeys = Object.keys(parsed);
  if (outputKeys.length !== inputKeys.length) {
    console.warn(
      `[variant-translator] AI output key count (${outputKeys.length}) ≠ input (${inputKeys.length}) — passing through`,
    );
    return rawOptions;
  }
  for (let i = 0; i < inputKeys.length; i++) {
    const inVals = rawOptions[inputKeys[i]];
    const outVals = parsed[outputKeys[i]];
    if (!Array.isArray(outVals) || outVals.length !== (inVals?.length || 0)) {
      console.warn(
        `[variant-translator] AI output value count mismatch on axis ${i} — passing through`,
      );
      return rawOptions;
    }
  }

  cache.set(cacheKey, parsed);
  return parsed;
}

// Test-only: clear the cache between tests.
export function _resetCache() {
  cache.clear();
}
