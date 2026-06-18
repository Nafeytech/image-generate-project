// ============================================
// Image Prompt Templates — v3 (Fallback only)
// ============================================
// Used ONLY when no reference image is available.
// When a reference IS available, the prompts in
// image-generator.js take precedence.

import fs from "fs";
import path from "path";

// ============================================
// Lifestyle Room Template System (System 8)
// ============================================
// Deterministic room selection by product (not by color variant).
// All variants of same product get SAME room.
// On re-runs, loads from disk first — title changes don't break selection.

const LIFESTYLE_ROOMS = [
  {
    id: 'japandi_living',
    description: 'Japandi living room with light oak floors, cream linen sofa, low wooden coffee table, shoji-inspired white walls, small potted bonsai'
  },
  {
    id: 'nordic_bedroom',
    description: 'Nordic bedroom with white walls, light birch wood furniture, white linen bedding, sheepskin throw, herringbone wood floor'
  },
  {
    id: 'minimal_study',
    description: 'Minimal home office with concrete-effect walls, dark walnut desk, Eames-style chair, bookshelf with neutral books, window with sheer curtain'
  },
  {
    id: 'warm_dining',
    description: 'Warm dining area with plaster walls in warm white, round walnut table, rattan chairs, dried pampas grass, terracotta accents'
  },
  {
    id: 'cozy_reading_nook',
    description: 'Cozy reading corner with built-in bookshelves, velvet armchair in dusty rose, wooden side table, Persian-inspired rug, large window'
  }
];

/**
 * Hash a string to a 32-bit unsigned integer.
 * Used to deterministically pick the same room for the same product.
 */
function hashString(str) {
  let hash = 0;
  for (const c of String(str || "")) {
    hash = (hash * 31 + c.charCodeAt(0)) >>> 0;
  }
  return hash;
}

/**
 * Select a room template deterministically by product slug.
 * @param {string} productSlug — sanitised product identifier
 * @returns {object} room template {id, description}
 */
export function selectRoomTemplate(productSlug) {
  const hash = hashString(productSlug);
  return LIFESTYLE_ROOMS[hash % LIFESTYLE_ROOMS.length];
}

/**
 * Save chosen room to disk so all variants (and re-runs) reuse it.
 * @param {object} room — {id, description}
 * @param {string} outputDir — run output directory
 */
export function saveRoomTemplate(room, outputDir) {
  try {
    fs.writeFileSync(
      path.join(outputDir, '_lifestyle-room-template.json'),
      JSON.stringify(room, null, 2)
    );
    console.log(`[RoomTemplate] Saved room template: ${room.id}`);
  } catch (err) {
    console.warn(`[RoomTemplate] Failed to save room template: ${err.message}`);
  }
}

/**
 * Load previously saved room template from disk.
 * Returns null if no saved template exists.
 * @param {string} outputDir — run output directory
 * @returns {object|null} room template or null
 */
export function loadRoomTemplate(outputDir) {
  try {
    const p = path.join(outputDir, '_lifestyle-room-template.json');
    if (fs.existsSync(p)) {
      const room = JSON.parse(fs.readFileSync(p, 'utf8'));
      console.log(`[RoomTemplate] Loaded existing room template from disk: ${room.id}`);
      return room;
    }
  } catch (err) {
    console.warn(`[RoomTemplate] Failed to load room template: ${err.message}`);
  }
  return null;
}

export const IMAGE_TEMPLATES = {
  hero_on: {
    name: "Hero — lamp on",
    buildPrompt: (lamp, color) => `
Professional e-commerce product photograph of a ${lamp.description} in ${color}.

COMPOSITION:
- Product perfectly centered, filling 65-70% of the 1:1 square frame
- Photographed at eye level with a slight 3/4 angle

LIGHTING:
- Even and soft studio lighting
- The product is ON — warm 2700K glow from the shade/diffuser
- CRITICAL: NO SHADOWS underneath the product. The product should have zero drop shadow.

BACKGROUND:
- Solid flat #D7D7D7 seamless studio backdrop — no gradient, no texture, no horizon

QUALITY:
- Must look like a real Canon EOS R5 photograph, NOT an AI render
- Tack-sharp focus, zero grain, zero artifacts
    `.trim(),
  },

  hero_off: {
    name: "Hero — lamp off",
    buildPrompt: (lamp, color) => `
Professional e-commerce product photograph of a ${lamp.description} in ${color}.
The product is completely OFF — no glow, no light emission.

COMPOSITION:
- IDENTICAL layout to a hero product shot — centered, 65-70% fill, 1:1 square
- Eye level with slight 3/4 angle

LIGHTING:
- Even and soft studio lighting
- Product is OFF — diffuser/shade appears unlit, showing true material colors
- CRITICAL: NO SHADOWS underneath the product. The product should have zero drop shadow.

BACKGROUND:
- Solid flat #D7D7D7 seamless studio backdrop

QUALITY:
- Real photograph quality — NOT a render
- Sharp focus, zero artifacts, clean edges
    `.trim(),
  },

  close_up: {
    name: "Close-up detail",
    buildPrompt: (lamp, color) => `
Macro detail photograph of a ${lamp.description} in ${color}.
Focus on the most interesting material texture.

COMPOSITION:
- Extreme close-up, material fills 85-90% of 1:1 frame
- Shallow depth of field at f/2.8 — sharp foreground, soft bokeh background
- Slight diagonal angle to show surface depth

LIGHTING:
- Soft raking sidelight from the left at low angle to emphasize texture
- Background: soft #D7D7D7 where visible

QUALITY:
- Hyper-detailed texture — every pore, grain, fiber visible
- IMPORTANT: Match the reference image texture. If the reference is a smooth hard surface (like plastic, resin, metal, or glass), DO NOT generate furry, fluffy, plush, or hairy textures. Keep it strictly smooth.
- Must look like a real macro photograph
- Zero AI smoothing — preserve natural material imperfections
    `.trim(),
  },

  lifestyle: {
    name: "Lifestyle scene",
    buildPrompt: (lamp, color) => `
Editorial interior photograph featuring a ${lamp.description} in ${color}.
The product is ON and provides warm atmospheric light.

SCENE:
- Modern Scandinavian interior with warm earth tones
- Natural materials: oak wood, linen, ceramic, wool
- The product must be clearly visible and prominently featured as the main subject. Ensure realistic physical scale and proportions for a standard residential room. Do NOT make it absurdly massive, but ensure it is easy to see.

COMPOSITION:
- Wide shot showing the product in its natural habitat at an accurate real-world scale
- Product positioned using rule of thirds — clear focal point but strictly NOT oversized
- Natural depth of field — product sharp, background gently soft
- 1:1 square format

LIGHTING:
- Warm golden hour light from a window mixed with the product's own glow
- Cozy evening atmosphere

QUALITY:
- Must look like a real editorial interior photograph from Kinfolk or Cereal magazine
- NOT an AI render — real textures, natural light behavior
- Warm color grading with subtle film-like quality
    `.trim(),
  },
};

export const IMAGE_ORDER = ["hero_on", "hero_off", "close_up", "lifestyle"];

export const IMAGE_CONFIG = {
  provider: process.env.IMAGE_PROVIDER || "openai",
  model: process.env.IMAGE_MODEL || "gpt-image-2",
  size: "1024x1024",
  quality: "high",
  outputSize: 1200,
};
