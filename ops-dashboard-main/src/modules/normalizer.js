// Helpers that turn raw scrape data into Shopify-ready, store-styled values.
// Each helper is a pure function; the SKU registry is the only mutable state
// and lives at module scope so collisions are detected within a process run.
//
// Per-locale option-name and colour-value translation moved to
// src/modules/variant-translator.js (one Claude call per (rawOptions,
// language)). The two helpers that stayed are pure regexes on the
// original source name — they pick out the colour and size axes
// regardless of language so the uploader knows which option is which.

// === Variant axis detection =================================================

// Locale-independent check for whether an option is the colour axis. Used by
// the uploader to route values through colour-specific dedup numbering and
// per-variant image linking, regardless of whether the source page is
// English, Dutch, German, French, or Italian.
export function isColorOption(originalName) {
  return /^(colou?r|kleur|farbe|couleur|colore)$/i.test(
    String(originalName || '').trim(),
  );
}

// Locale-independent check for whether an option is the size axis. Used by
// the uploader to route values through the sizing-format mapper.
// German "Größe" uses ß (eszett); the ASCII fallback is "Groesse" with -sse.
// Italian sources sometimes use "Dimensione" instead of (or alongside)
// "Taglia"; both are accepted.
export function isSizeOption(originalName) {
  return /^(size|maat|größe|groesse|taille|taglia|dimensione)$/i.test(
    String(originalName || '').trim(),
  );
}

// === Title Case (Dutch + English) ============================================

const NL_LOWER_WORDS = new Set([
  'de', 'het', 'een',
  'van', 'in', 'op', 'met', 'en', 'aan', 'voor', 'te', 'bij', 'om',
  'uit', 'naar', 'door', 'tussen', 'achter',
]);

const EN_LOWER_WORDS = new Set([
  'a', 'an', 'the',
  'of', 'in', 'on', 'at', 'to', 'for', 'and', 'or', 'but', 'with', 'from',
]);

export function titleCaseDutch(input) {
  return titleCaseWith(input, NL_LOWER_WORDS, { firstAlwaysUpper: true, lastAlwaysUpper: false });
}

export function titleCaseEnglish(input) {
  return titleCaseWith(input, EN_LOWER_WORDS, { firstAlwaysUpper: true, lastAlwaysUpper: true });
}

// "Strict" Title Case: every word is capitalised, including short words like
// the / of / in / and. Hyphenated compounds also get every segment capitalised
// ("t-shirt" → "T-Shirt"). Used by stores that want maximally consistent
// catalog formatting, e.g. Viva Fashion.
export function titleCaseStrict(input) {
  if (!input) return input;
  return String(input).trim().split(/\s+/).map((word) => {
    if (word.includes('-')) {
      return word.split('-').map(capitalizeFirst).join('-');
    }
    return capitalizeFirst(word);
  }).join(' ');
}

// French-standard sentence case: only the first word is forced to upper. We
// do NOT lowercase later words because the AI is responsible for keeping
// proper nouns (Paris, Clément, brand names, etc.) capitalised. Trust the
// model; this post-processor is a guardrail for the first character only.
export function titleCaseFrench(input) {
  if (!input) return input;
  const words = String(input).trim().split(/\s+/);
  return words
    .map((word, idx) => (idx === 0 ? capitalizeFirst(word) : word))
    .join(' ');
}

// Per-store titleCase strategy takes priority over the language-based
// dispatcher. Recognised strategies: dutch_smart, english_smart,
// strict_capitalize_all, french_standard. Anything else (or omitted) falls
// back to the language dispatcher so existing stores without an explicit
// strategy keep their behaviour.
export function titleCase(input, language = 'nl', strategy = null) {
  switch (strategy) {
    case 'strict_capitalize_all': return titleCaseStrict(input);
    case 'english_smart':         return titleCaseEnglish(input);
    case 'dutch_smart':           return titleCaseDutch(input);
    case 'french_standard':       return titleCaseFrench(input);
    default:
      if (language === 'en') return titleCaseEnglish(input);
      if (language === 'fr') return titleCaseFrench(input);
      return titleCaseDutch(input);
  }
}

function titleCaseWith(input, lowerSet, { firstAlwaysUpper, lastAlwaysUpper }) {
  if (!input) return input;
  const words = String(input).trim().split(/\s+/);
  return words
    .map((word, idx) => {
      const isFirst = idx === 0;
      const isLast = idx === words.length - 1;
      const isProtected =
        (isFirst && firstAlwaysUpper) || (isLast && lastAlwaysUpper);
      if (!isProtected && lowerSet.has(word.toLowerCase())) {
        return word.toLowerCase();
      }
      // Hyphenated compounds: only the first segment is capitalized
      // ("t-shirt" → "T-shirt").
      if (word.includes('-')) {
        const parts = word.split('-');
        return parts
          .map((p, i) => (i === 0 ? capitalizeFirst(p) : p.toLowerCase()))
          .join('-');
      }
      return capitalizeFirst(word);
    })
    .join(' ');
}

function capitalizeFirst(word) {
  if (!word) return word;
  return word.charAt(0).toUpperCase() + word.slice(1).toLowerCase();
}

// === SKU generation ==========================================================

const SKU_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
const SKU_LENGTH = 6;
const skuRegistry = new Set();

export function generateSku(prefix = 'XX') {
  const cleanPrefix = String(prefix || 'XX').trim().toUpperCase() || 'XX';
  for (let attempt = 0; attempt < 10; attempt++) {
    let suffix = '';
    for (let i = 0; i < SKU_LENGTH; i++) {
      suffix += SKU_ALPHABET[Math.floor(Math.random() * SKU_ALPHABET.length)];
    }
    const sku = `${cleanPrefix}-${suffix}`;
    if (!skuRegistry.has(sku)) {
      skuRegistry.add(sku);
      return sku;
    }
  }
  throw new Error('SKU generator collided 10 times in a row — registry is corrupt');
}

export function _resetSkuRegistryForTests() {
  skuRegistry.clear();
}

// === Audience detection ======================================================

export function detectAudience(...sources) {
  const haystack = sources
    .filter(Boolean)
    .map((s) => String(s).toLowerCase())
    .join(' ');
  if (!haystack) return null;

  // Returned tokens stay in the existing Dutch space (heren / dames / uniseks)
  // so the by_audience collection mapping keys keep working unchanged. The
  // alt-text builder is responsible for translating into the store's output
  // language (e.g. dames → femmes for FR).
  if (/\b(women|womens|woman|dames|femme|femmes)\b|women's/.test(haystack)) return 'dames';
  if (/\b(men|mens|heren|homme|hommes)\b|men's/.test(haystack)) return 'heren';
  if (/\b(unisex|uniseks|uni-sex|unisexe|mixte)\b/.test(haystack)) return 'uniseks';
  return null;
}

// === Product type detection (multilingual) ===================================
//
// Shopify has two separate fields:
//   - product_type: short, store-language label (e.g. "Pull" for FR,
//     "Trui" for NL, "Sweater" for EN). Goes in the "Type" field shown at
//     the top of the product editor.
//   - product_category: a hierarchical Google-style taxonomy string (e.g.
//     "Apparel & Accessories > Clothing > Outerwear"). Goes in the
//     "Category" field via the REST product_category attribute.
//
// Single source of truth: each rule has a stable language-independent `key`,
// the keywords (any locale, including French) that map to it, the Google
// taxonomy string, and the per-language display translations.
//
// Order matters when keywords overlap — put the more-specific rule first
// (backpack before bag because "sac à dos" must beat "sac"; t-shirt before
// shirt; etc.). Multi-word keywords like "sac à dos" are matched as a whole
// phrase against the diacritic-stripped lowercased text. Single-word keywords
// go through the existing tokenised plural-aware matcher.

const TYPE_RULES = [
  { key: 'backpack',
    keywords: ['rugzak', 'backpack', 'sac à dos', 'sac a dos'],
    googleCategory: 'Apparel & Accessories > Handbags, Wallets & Cases > Handbags',
    translations: { en: 'Backpack', nl: 'Rugzak', fr: 'Sac à dos' } },
  { key: 'bag',
    keywords: ['tas', 'bag', 'sac', 'sac à main', 'sac a main', 'cabas'],
    googleCategory: 'Apparel & Accessories > Handbags, Wallets & Cases > Handbags',
    translations: { en: 'Bag', nl: 'Tas', fr: 'Sac' } },
  { key: 't-shirt',
    keywords: ['t-shirt', 'tshirt', 'tee', 'polo', 'top'],
    googleCategory: 'Apparel & Accessories > Clothing > Shirts & Tops',
    translations: { en: 'T-shirt', nl: 'T-shirt', fr: 'T-shirt' } },
  { key: 'shirt',
    keywords: ['chemise', 'overhemd', 'shirt'],
    googleCategory: 'Apparel & Accessories > Clothing > Shirts & Tops',
    translations: { en: 'Shirt', nl: 'Overhemd', fr: 'Chemise' } },
  { key: 'sweater',
    keywords: ['trui', 'sweater', 'hoodie', 'pull', 'pullover', 'pull-over', 'sweat', 'sweatshirt'],
    googleCategory: 'Apparel & Accessories > Clothing > Sweaters',
    translations: { en: 'Sweater', nl: 'Trui', fr: 'Pull' } },
  { key: 'cardigan',
    keywords: ['cardigan', 'gilet', 'vest'],
    googleCategory: 'Apparel & Accessories > Clothing > Sweaters',
    translations: { en: 'Cardigan', nl: 'Vest', fr: 'Gilet' } },
  { key: 'jacket',
    keywords: ['jas', 'jacket', 'coat', 'manteau', 'veste', 'blouson', 'bomber', 'parka', 'windjack'],
    googleCategory: 'Apparel & Accessories > Clothing > Outerwear',
    translations: { en: 'Jacket', nl: 'Jas', fr: 'Veste' } },
  { key: 'pants',
    keywords: ['broek', 'pants', 'jeans', 'jean', 'chino', 'joggers', 'pantalon'],
    googleCategory: 'Apparel & Accessories > Clothing > Pants',
    translations: { en: 'Pants', nl: 'Broek', fr: 'Pantalon' } },
  { key: 'shorts',
    keywords: ['short', 'shorts', 'bermuda'],
    googleCategory: 'Apparel & Accessories > Clothing > Shorts',
    translations: { en: 'Shorts', nl: 'Short', fr: 'Short' } },
  { key: 'dress',
    keywords: ['jurk', 'dress', 'robe'],
    googleCategory: 'Apparel & Accessories > Clothing > Dresses',
    translations: { en: 'Dress', nl: 'Jurk', fr: 'Robe' } },
  { key: 'skirt',
    keywords: ['rok', 'skirt', 'jupe'],
    googleCategory: 'Apparel & Accessories > Clothing > Skirts',
    translations: { en: 'Skirt', nl: 'Rok', fr: 'Jupe' } },
  { key: 'suit',
    keywords: ['pak', 'suit', 'costume'],
    googleCategory: 'Apparel & Accessories > Clothing > Suits',
    translations: { en: 'Suit', nl: 'Pak', fr: 'Costume' } },
  { key: 'blazer',
    keywords: ['blazer'],
    googleCategory: 'Apparel & Accessories > Clothing > Suits',
    translations: { en: 'Blazer', nl: 'Blazer', fr: 'Blazer' } },
  { key: 'socks',
    keywords: ['sok', 'socks', 'kous', 'chaussette', 'chaussettes'],
    googleCategory: 'Apparel & Accessories > Clothing > Socks',
    translations: { en: 'Socks', nl: 'Sokken', fr: 'Chaussettes' } },
  { key: 'underwear',
    keywords: ['ondergoed', 'underwear', 'boxer', 'briefs', 'slip', 'culotte', 'sous-vêtement', 'sous-vetement'],
    googleCategory: 'Apparel & Accessories > Clothing > Underwear',
    translations: { en: 'Underwear', nl: 'Ondergoed', fr: 'Sous-vêtement' } },
  { key: 'shoes',
    keywords: ['schoen', 'shoes', 'sneaker', 'sneakers', 'basket', 'baskets', 'chaussure', 'chaussures'],
    googleCategory: 'Apparel & Accessories > Shoes',
    translations: { en: 'Shoes', nl: 'Schoenen', fr: 'Chaussures' } },
  { key: 'boots',
    keywords: ['boots', 'botte', 'bottes', 'laarzen'],
    googleCategory: 'Apparel & Accessories > Shoes',
    translations: { en: 'Boots', nl: 'Laarzen', fr: 'Bottes' } },
  { key: 'belt',
    keywords: ['riem', 'belt', 'ceinture'],
    googleCategory: 'Apparel & Accessories > Clothing Accessories > Belts',
    translations: { en: 'Belt', nl: 'Riem', fr: 'Ceinture' } },
  { key: 'hat',
    keywords: ['pet', 'cap', 'hoed', 'hat', 'casquette', 'chapeau'],
    googleCategory: 'Apparel & Accessories > Clothing Accessories > Hats',
    translations: { en: 'Hat', nl: 'Hoed', fr: 'Chapeau' } },
  { key: 'scarf',
    keywords: ['sjaal', 'scarf', 'écharpe', 'echarpe', 'foulard'],
    googleCategory: 'Apparel & Accessories > Clothing Accessories > Scarves & Shawls',
    translations: { en: 'Scarf', nl: 'Sjaal', fr: 'Écharpe' } },
];

const FALLBACK_GOOGLE_CATEGORY = 'Apparel & Accessories > Clothing';

// detectShortType returns the display string in the requested language (or
// English fallback) — null when no rule matches so the uploader leaves the
// Type field empty rather than guessing.
export function detectShortType(text, language = 'en') {
  return detectShortTypeMeta(text, language)?.displayName || null;
}

// Same detection but exposes the rule key, the keyword that triggered the
// match, and which language the display string came from. Used by the
// uploader for the [type-detection] log line.
export function detectShortTypeMeta(text, language = 'en') {
  const detected = detectTypeKey(text);
  if (!detected) return null;
  const rule = TYPE_RULES.find((r) => r.key === detected.key);
  if (!rule || !rule.translations) return null;
  const requested = rule.translations[language];
  const displayName = requested || rule.translations.en || null;
  if (!displayName) return null;
  return {
    key: rule.key,
    displayName,
    matchedKeyword: detected.matchedKeyword,
    language: requested ? language : 'en',
  };
}

// detectGoogleCategory always returns a value (falls back to a generic
// Clothing category) since the Category field benefits from a default.
export function detectGoogleCategory(text) {
  const detected = detectTypeKey(text);
  if (!detected) return FALLBACK_GOOGLE_CATEGORY;
  const rule = TYPE_RULES.find((r) => r.key === detected.key);
  return rule?.googleCategory || FALLBACK_GOOGLE_CATEGORY;
}

function detectTypeKey(text) {
  if (!text) return null;
  const lower = String(text).toLowerCase();
  const normalized = stripDiacritics(lower);
  const tokens = normalized.split(/[^a-z0-9-]+/).filter(Boolean);
  for (const rule of TYPE_RULES) {
    for (const kw of rule.keywords) {
      const kwNorm = stripDiacritics(String(kw).toLowerCase());
      const matched = kwNorm.includes(' ')
        ? matchPhrase(normalized, kwNorm)
        : tokens.some((t) => tokenMatchesKeyword(t, kwNorm));
      if (matched) return { key: rule.key, matchedKeyword: kw };
    }
  }
  return null;
}

function stripDiacritics(s) {
  // NFD splits accented characters into base + combining mark; the second
  // step then drops every combining mark in U+0300–U+036F.
  return s.normalize('NFD').replace(/[̀-ͯ]/g, '');
}

// Substring match for multi-word keywords (e.g. "sac à dos") with non-word
// boundaries on both sides so it doesn't false-positive inside longer runs.
function matchPhrase(normalizedText, kwNorm) {
  const escaped = kwNorm.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|[^a-z0-9-])${escaped}(?:[^a-z0-9-]|$)`).test(normalizedText);
}

function tokenMatchesKeyword(token, kw) {
  // Both token and kw can be singular or plural; expand each to all forms
  // (English -s/-es, Dutch -en, Dutch doubled-consonant plurals like
  // jas↔jassen) and check for any overlap.
  const a = formsOf(token);
  for (const f of formsOf(kw)) if (a.has(f)) return true;
  return false;
}

function formsOf(s) {
  const out = new Set([s]);
  // Singular forms (strip common plural suffixes).
  if (s.endsWith('s') && s.length > 2) out.add(s.slice(0, -1));
  if (s.endsWith('es') && s.length > 3) {
    // English -es plural is only valid when the singular ends in s/x/ch/sh/z
    // or in -o (dresses → dress, boxes → box, watches → watch, dishes → dish,
    // potatoes → potato). Without this guard 'veste' (FR jacket) would
    // reduce to 'vest' and collide with the English 'vest' (cardigan) kw.
    const stem = s.slice(0, -2);
    if (/(ss|sh|ch|x|z|o)$/.test(stem)) out.add(stem);
  }
  if (s.endsWith('en') && s.length > 3) {
    const stem = s.slice(0, -2);
    out.add(stem);
    if (stem.length >= 3 && stem[stem.length - 1] === stem[stem.length - 2]) {
      out.add(stem.slice(0, -1));
    }
  }
  // Plural forms (append common plural suffixes).
  const last = s.charAt(s.length - 1);
  out.add(s + 's');
  // English -es plural only when the word's last char selects it.
  if (/[sxz]$/.test(s) || /(ch|sh)$/.test(s)) out.add(s + 'es');
  out.add(s + 'en');
  if (s.length >= 3 && /[bcdfghjklmnpqrstvwxyz]/.test(last)) {
    out.add(s + last + 'en');
  }
  return out;
}

// === Size mapping ============================================================
//
// applySizeMapping(rawValue, mapping) translates a raw size value (a letter
// like "M" or a number like "10") to the store's configured size format
// string (e.g. "10 (M)"). The mapping is the per-store
// `sizing.mapping` object — keys are letter sizes, values are the formatted
// strings. Aliases like XXL → 2XL are normalised before lookup.
// If the raw value is a number, we reverse-lookup by matching the leading
// number of each formatted entry. Anything that doesn't match passes
// through unchanged.

const SIZE_ALIASES = new Map([
  ['XXL', '2XL'],
  ['XXXL', '3XL'],
  ['XXXXL', '4XL'],
]);

function normaliseSizeAlias(s) {
  const u = String(s).trim().toUpperCase();
  return SIZE_ALIASES.get(u) || u;
}

export function applySizeMapping(rawValue, mapping) {
  if (!mapping || typeof mapping !== 'object') return rawValue;
  const trimmed = String(rawValue).trim();
  if (!trimmed) return rawValue;

  // 1. Direct letter lookup (with alias normalisation, both as-is and upper).
  const aliased = normaliseSizeAlias(trimmed);
  if (Object.prototype.hasOwnProperty.call(mapping, aliased)) {
    return mapping[aliased];
  }
  if (Object.prototype.hasOwnProperty.call(mapping, trimmed)) {
    return mapping[trimmed];
  }

  // 2. Numeric reverse-lookup: input is just digits (e.g. "10") and we
  //    find the formatted entry whose leading number matches.
  if (/^\d+$/.test(trimmed)) {
    for (const formatted of Object.values(mapping)) {
      const lead = String(formatted).match(/^(\d+)/);
      if (lead && lead[1] === trimmed) return formatted;
    }
  }

  return rawValue;
}

// === Alt-text ================================================================

// Locale-aware alt-text builder. No brand name in the output (Google Merchant
// Center policy). Missing color or audience segments are dropped.
//
//   nl: "{titel} in {kleur} voor {doelgroep}"   (audience pass-through)
//   en: "{title} in {color} for {audience}"     (audience='unisex' → 'everyone')
//   fr: "{titre} en {couleur} pour {audience}"  (heren→hommes, dames→femmes,
//                                                uniseks/unisex→tous)
export function buildAltText({ title, color, audience, language = 'nl' }) {
  let s = String(title || '').toLowerCase().trim();
  if (color) {
    const colorPrep = language === 'fr' ? 'en' : 'in';
    s += ` ${colorPrep} ${String(color).toLowerCase()}`;
  }
  if (audience) {
    let label = audience;
    if (language === 'en' && audience === 'unisex') {
      label = 'everyone';
    } else if (language === 'fr') {
      if (audience === 'heren') label = 'hommes';
      else if (audience === 'dames') label = 'femmes';
      else if (audience === 'uniseks' || audience === 'unisex') label = 'tous';
    }
    const audPrep =
      language === 'fr' ? 'pour' : language === 'en' ? 'for' : 'voor';
    s += ` ${audPrep} ${label}`;
  }
  return s;
}
