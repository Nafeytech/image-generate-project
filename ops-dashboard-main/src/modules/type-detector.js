// Resolves a product Type for the Shopify product_type field, in three steps:
//
//   1. Keyword match against the locale-aware TYPE_RULES table in normalizer.
//      Hits return the per-language display string (e.g. "Pull" for FR).
//   2. AI fallback. Asks Claude to return a single, generic, one-word
//      product type in the store's language using the AI-rewritten title +
//      description. Used when the keyword table can't resolve the title
//      (e.g. "Débardeur drapé femme" — débardeur isn't in the keyword list).
//   3. Hard default per language so the Type field is never left empty,
//      even when the AI is unreachable or returns garbage.
//
// All three layers log a single [type-detection] line so the operator can
// see which path won and why.

import { generateText } from '../lib/gemini-wrapper.js';

import { detectShortTypeMeta } from './normalizer.js';

const DEFAULT_TYPE = {
  en: 'Apparel',
  nl: 'Kleding',
  fr: 'Vêtement',
};

const LANG_LABEL = {
  en: 'English',
  nl: 'Dutch',
  fr: 'French',
};

// Returns { displayName, source, key } where source is one of
// 'keyword' | 'ai' | 'default'. key is the canonical TYPE_RULES key when
// the keyword path won, otherwise null.
export async function resolveProductType({ product, language = 'en', storeSlug = '?', onUsage }) {
  // 1. Keyword match — instant and free.
  const meta = detectShortTypeMeta(product?.title, language);
  if (meta) {
    console.log(
      `[type-detection] ${storeSlug}: matched keyword "${meta.matchedKeyword}" → Type: "${meta.displayName}" (${meta.language})`,
    );
    return { displayName: meta.displayName, source: 'keyword', key: meta.key };
  }

  // 2. AI fallback — for titles that don't fit the keyword table.
  if (process.env.GEMINI_API_KEY) {
    try {
      const aiType = await callAiForType({ product, language, onUsage });
      if (aiType) {
        console.log(
          `[type-detection] ${storeSlug}: no keyword match — AI fallback returned: "${aiType}"`,
        );
        return { displayName: aiType, source: 'ai', key: null };
      }
    } catch (err) {
      console.warn(
        `[type-detection] ${storeSlug}: AI fallback failed — ${err.message}`,
      );
    }
  } else {
    console.warn(
      `[type-detection] ${storeSlug}: no keyword match and GEMINI_API_KEY missing — using default`,
    );
  }

  // 3. Hard default per language. The Type field is never left empty.
  const fallback = DEFAULT_TYPE[language] || DEFAULT_TYPE.en;
  console.log(
    `[type-detection] ${storeSlug}: using default "${fallback}"`,
  );
  return { displayName: fallback, source: 'default', key: null };
}

async function callAiForType({ product, language, onUsage }) {
  const langLabel = LANG_LABEL[language] || LANG_LABEL.en;
  const prompt = [
    'You are determining the product type for a fashion item.',
    '',
    `Product title: ${product?.title || '(no title)'}`,
    `Product description: ${stripHtml(product?.descriptionHtml) || '(no description)'}`,
    '',
    `Return ONE single-word product type in ${langLabel}. Examples:`,
    '- English: Dress, Top, Sweater, Jacket, Pants, Shoes, Bag, Hat',
    '- Dutch: Jurk, Top, Trui, Jas, Broek, Schoenen, Tas, Hoed',
    '- French: Robe, Top, Pull, Veste, Pantalon, Chaussures, Sac, Chapeau',
    '',
    'Use the most common, generic term. Do not include adjectives or modifiers.',
    'Return only the single word, no quotes, no explanation.',
  ].join('\n');

  const response = await generateText({
    model: 'gemini-2.5-flash',
    maxTokens: 32,
    prompt: prompt
  });
  
  if (typeof onUsage === 'function' && response.usage) {
    try { onUsage(response.usage); } catch { /* never let metering break upload */ }
  }

  const text = (response.text || '').trim();
  if (!text) return null;

  // Strip surrounding quotes/punctuation/asterisks the model sometimes
  // wraps around the answer despite the "no quotes" instruction.
  const cleaned = text.replace(/^["'`*\s]+|["'`*.,!?\s]+$/g, '');
  if (!cleaned) return null;

  // Take only the first whitespace-delimited token in case the model
  // ignored "single word" and returned a phrase ("Maxi Dress" → "Maxi").
  // Then re-capitalise to keep formatting consistent across paths.
  const word = cleaned.split(/\s+/)[0];
  return word.charAt(0).toUpperCase() + word.slice(1);
}

function stripHtml(html) {
  return String(html || '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 500);
}
