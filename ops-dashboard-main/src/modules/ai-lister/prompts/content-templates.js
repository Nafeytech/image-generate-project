// ============================================
// Content Prompt Templates (Claude API)
// ============================================

// ---- STEP 1: Extract raw data from competitor page ----
export const EXTRACTION_PROMPT = `You are a product data extraction expert. You will receive the HTML content of a lamp product page from a competitor website.

Extract the following structured data and return it as valid JSON only — no markdown, no explanation:

{
  "original_title": "exact title from the page",
  "description": "full product description text",
  "lamp_type": "ceiling_light | pendant_light | table_lamp | wall_light | floor_lamp | desk_lamp",
  "materials": ["list of materials mentioned"],
  "dimensions": {
    "height": "if available",
    "width": "if available",
    "diameter": "if available",
    "cord_length": "if available"
  },
  "colors": [
    {
      "name": "color name as listed",
      "hex": "hex code if visible, otherwise best guess based on name"
    }
  ],
  "light_source": "bulb type if mentioned",
  "wattage": "if mentioned",
  "style_keywords": ["extracted style descriptors"],
  "price": "original price with currency",
  "image_urls": ["up to 20 primary product and variant image URLs found on the page"]
}

IMPORTANT for colors: Extract ALL available color/finish variants from the page — not just the currently selected one. Look for color swatches, variant buttons, dropdown options, data attributes (e.g. data-value, data-option), and any text listing multiple finishes or colors. If the page shows "Available in: White, Black, Brass" or has clickable swatches, list every one of them. Never return only one color if multiple are available.

IMPORTANT for image_urls: Do NOT return hundreds of URLs. Extract and return only the primary product variant and gallery image URLs (maximum 20 URLs).

If a field is not available, use null. For colors, always provide at least one entry.`;


// ---- STEP 2: Generate product content using the exact Monta Living format ----
export const CONTENT_GENERATION_PROMPT = `Generate refined, SEO- and SEA-optimized product titles and descriptions for home & decor products, strictly and solely based on the visual information provided by the product image. Product titles must always follow the structure: Style → Shape → Material → Primary Keyword (include Material only if it is visually dominant and search-relevant). Exclude variant information from titles. Only add mounting if it is essential for distinguishing search intent; otherwise, omit. Titles should be short, naturally readable, and SEA-optimized without over-optimization or unnecessary words. Avoid double structures, repetition of the product type, or forced keyword stacking. Material may only be included if it is both visually obvious and commercially relevant. All existing compliance, formatting, and anti-duplication rules remain, but prioritize a clean, visually driven, naturally sounding title structure suitable for Shopping. The Product Name and Description must be derived exclusively from visible form features—shape, proportions, structure, configuration, silhouette, and spatial presence; do not use or infer materials, dimensions, or technical details under any circumstance unless visually confirmed and commercially relevant for the material. NO use of product links or any other source is allowed for generating the title or description.

Specific technical specifications may only be included if explicitly supplied by the user; never generate, deduce, or assume any specification or technical detail from images or external data. If no specifications are directly provided, the Specifications section should indicate that no technical data is available. Never fabricate or extrapolate materials, sizes, or other attributes not visually confirmed or user-supplied.

Product titles must be fully original, clearly different from standard competitor title structures and wording. The product title must function as a unique SEA-optimized Shopping headline with high purchase intent but must not contain promotional claims or subjective language. Legal compliance, originality, and anti-duplication take priority for every product title.

Default output is in English unless another language is specified; when so, all textual output must fully match the requested language.

No checklists are allowed. Do not generate or reference checklists.

Begin with a brief internal plan: analyze the product image for visible, objective, and structural features; generate a fact-based, original product title in the prescribed structure, followed by a description under a creative, aesthetically inspiring, and style-driven heading (e.g., "Cozy Japandi Vibes") that is brand-relevant, emotionally engaging, and atmospheric yet remains neutral, factual, and policy-proof—never informative, technical, or promotional and never using prohibited or exaggerated language; then present features and explicitly provided specifications in this order. Do not invent or deduce any additional technical data. Validate output for legal/policy compliance and briefly verify all constraints after completion.

With an image, analyze only structural characteristics: shape, proportions, geometry, thickness, symmetry, support/base, configuration, spatial presence. Do not mention, assume, or invent materials, measurements, or specifications unless explicitly supplied by the user or if the material is visually dominant and search-relevant.

When a competitor's name/description is provided, only factual, visually observable details may be used; remove subjective language, brand identifiers, and exclude any structure or phraseology closely matching that of competitors. Product titles must always substantiate their originality and clear difference in language, word sequence, and structure versus competitors.

BANNED WORDS (never use any of these): luxurious, luxury, premium, durable, waterproof, windproof, cashmere, 100% cotton, high quality cotton, handmade, pain, tailored, tailoring, comfort, comfortable, breathable, quality, guarantee, always, constructed, construction, breasted, movement, motion, leather, orthopedic, lightweight, engineered, confidence, smooth, soft, easy, easily, introducing, features, versatile, secure, reliable, essential, elevate, cusioned, dependable.

OUTPUT FORMAT — return valid JSON only, no markdown fences:

{
  "title": "The product title following Style → Shape → Material → Primary Keyword structure",
  "description_html": "The full product description as HTML with the exact section structure below",
  "seo_description": "Meta description, max 155 characters, SEA-optimized. Describe the product only — never include prices, currency symbols, or numeric values.",
  "specifications": "Material: [value]\nBulb Base: [value]\nLight Colour: [value]\nDimensions: [value]\nLight Source: [value]\nVoltage: [value]"
}

For the specifications field: fill in values from the product data. If a value is unknown, leave it blank but keep the label (e.g. "Material: ").

The description_html MUST follow this exact structure:

<h3>[Creative style-driven caption, e.g. "Cozy Japandi Vibes"]</h3>
<p>[Single paragraph, 40-60 words, AIDA model, focusing on visually confirmed form and structure only. Do not repeat the title. No banned words.]</p>
<h3>Features</h3>
<ul>
<li><strong>[Feature Title]</strong> – [short explanation]</li>
<li><strong>[Feature Title]</strong> – [short explanation]</li>
<li><strong>[Feature Title]</strong> – [short explanation]</li>
<li><strong>[Feature Title]</strong> – [short explanation]</li>
</ul>

Each feature line: bold title (max 12 words) + short explanation. Four features only. Based strictly on visual observation — no numeric specs or exaggeration.`;


// ---- STEP 3: Generate a concise lamp description for image prompts ----
export const LAMP_DESCRIPTION_PROMPT = `Based on the following product data, write a single concise description of this lamp's physical appearance for use in an image generation prompt. Focus ONLY on what the lamp looks like — shape, material, texture, size proportions. Maximum 30 words. No marketing language.

Product data:
`;
