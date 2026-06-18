import { generateText } from '../lib/gemini-wrapper.js';

import { titleCase } from './normalizer.js';

export async function generateContent({ product, toneMarkdown, storeConfig, onUsage }) {
  if (!toneMarkdown || !toneMarkdown.trim()) {
    throw new Error(
      `Store '${storeConfig?.slug || 'unknown'}' has no tone.md content`,
    );
  }

  const userPrompt = buildUserPrompt(product, storeConfig);

  const response = await generateText({
    model: "gemini-2.5-flash",
    maxTokens: 2000,
    systemInstruction: toneMarkdown,
    prompt: userPrompt
  });

  if (typeof onUsage === 'function' && response.usage) {
    try { onUsage(response.usage); } catch { /* never let metering break upload */ }
  }

  const text = response.text;

  const parsed = parseJson(text);
  validate(parsed);
  parsed.title = titleCase(
    parsed.title,
    storeConfig?.language || 'nl',
    storeConfig?.titleCase || null,
  );
  return parsed;
}

export function buildUserPrompt(p, storeConfig) {
  const optionLines =
    !p.options || p.options.length === 0
      ? 'No variants.'
      : p.options.map((o) => `- ${o.name}: ${o.values.join(', ')}`).join('\n');

  const language = storeConfig?.language || 'nl';
  const langLabel =
    language === 'en' ? 'English'
    : language === 'fr' ? 'French'
    : 'Dutch';
  const bulletStyle = storeConfig?.bulletStyle || 'markdown_asterisk';
  const lines = [
    `Generate product copy for the store "${storeConfig.name}".`,
    `Output language: ${langLabel}. The store's tone.md (system prompt) is authoritative on style — this is just the canonical language.`,
  ];
  if (bulletStyle === 'unicode_dot') {
    lines.push(
      "Bullet character: in body_html, prefix EVERY list item with the literal Unicode dot '•' (U+2022). Do not use a hyphen, asterisk, or en-dash, and do not rely on the default <ul>/<li> bullet rendering — the literal '•' must appear in the HTML text content.",
    );
  }
  lines.push(
    '',
    'Source product (scraped from a competitor — rewrite in our store voice, do not copy):',
    `- Original title: ${p.title}`,
  );
  if (p.vendor) lines.push(`- Original vendor: ${p.vendor}`);
  if (p.price != null) {
    lines.push(`- Competitor price: ${p.price} ${storeConfig.currency || ''}`.trim());
  }
  lines.push(
    '',
    'Original description HTML (may include competitor branding — strip it):',
    p.descriptionHtml || '(none)',
    '',
    'Variant options on this product:',
    optionLines,
    '',
    'CRITICAL FOR THE FIRST H3 HEADING (description title):',
    `- Generate a creative, emotional, benefit-driven title (3-5 words in ${langLabel}).`,
    '- Do NOT copy or paraphrase any heading from the source page.',
    '- Do NOT use sizing advice ("runs small", "valt groter", "taglia piccola"), promotional badges ("new", "sale"), or season references.',
    "- The title must reflect the product's STYLE or VISUAL APPEAL, not practical info.",
    '- Examples of good titles: "Effortless Coastal Elegance" (EN), "Tijdloze Mediterraanse Snit" (NL), "Élégance Méditerranéenne" (FR)',
    '- Examples of BAD titles (do not use): "Runs large — order one size smaller", "New arrival", "Best seller"',
    '',
    'ORIGINALITY REQUIREMENT (critical):',
    'The output description must be substantively different from the source product description.',
    '- Do NOT copy any sentence verbatim from the source.',
    "- Do NOT mirror the source's sentence structure or paragraph flow.",
    '- Use different vocabulary, different sentence rhythm, different angle of focus.',
    '- Reference the same product attributes (cut, fit, structure, silhouette) but describe them in your own words.',
    '',
    'Validation: if your output contains any 5+ word sequence that appears in the source, rewrite that sentence.',
    '',
    'Return ONLY a JSON object — no preamble, no markdown fences. Schema:',
    '{',
    '  "title": "new product title",',
    '  "description_html": "HTML body for Shopify body_html (use <p>, <ul>, <li>; no <html>/<body> wrapper)",',
    '  "seo_meta_description": "140–160 char plain-prose meta description"',
    '}',
  );
  return lines.join('\n');
}

export function parseJson(text) {
  let s = String(text || '').trim();
  s = s.replace(/^```(?:json)?\s*/i, '').replace(/```\s*$/i, '').trim();
  try {
    return JSON.parse(s);
  } catch (err) {
    throw new Error(
      `Claude response was not valid JSON: ${err.message}\n--- response ---\n${text}`,
    );
  }
}

function validate(parsed) {
  for (const key of ['title', 'description_html', 'seo_meta_description']) {
    if (typeof parsed[key] !== 'string' || !parsed[key].trim()) {
      throw new Error(`Claude response missing required field "${key}"`);
    }
  }
}
