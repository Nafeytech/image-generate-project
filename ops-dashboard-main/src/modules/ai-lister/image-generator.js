// AI Lister image-generator — produces a 4-image set per color
// (hero_on, hero_off, close_up, lifestyle) using Gemini image models.
//
// Simplified approach: strong reference image + simple direct prompts.
// The reference image IS the ground truth — the prompt just tells the
// model what to do with it (background, lighting state, scene).
//
// Multi-model retry: gemini-3-pro-image-preview (best quality) with
// fallback to gemini-3.1-flash-image-preview (when Pro is overloaded).

import dns from "node:dns";
dns.setDefaultResultOrder("ipv4first");

import { setGlobalDispatcher, Agent } from "undici";
setGlobalDispatcher(new Agent({ connect: { timeout: 120000 } }));

import OpenAI, { toFile } from "openai";
import { GoogleGenAI } from "@google/genai";
import fs from "fs/promises";
import path from "path";
import sharp from "sharp";
import {
  IMAGE_TEMPLATES,
  IMAGE_ORDER,
  IMAGE_CONFIG,
} from "./prompts/image-templates.js";

const openai = new OpenAI({
  timeout: 120000,
});

// Gemini client for IMAGE GENERATION only.
const imageApiKey = process.env.GEMINI_IMAGE_API_KEY || process.env.GEMINI_API_KEY;
const gemini = imageApiKey
  ? new GoogleGenAI({ apiKey: imageApiKey })
  : null;

// ============================================================================
// Prompt building blocks — simple, direct, proven
// ============================================================================

// Strict product fidelity block — injected into EVERY image prompt.
const TRUE_COMPOSITING = `[TRUE COMPOSITING MODE - ZERO HALLUCINATION]
CRITICAL: You are acting strictly as an image compositor, NOT an artist.
1. DO NOT ADD ANY EXTRA OBJECTS, shapes, geometric forms, cones, plates, or decorative elements behind, near, or attached to the product.
2. The product must be cleanly placed against the background. ABSOLUTELY NO extra elements should be visible behind the shade, inside the shade, mount, or rods.
3. You must not "fill in" or hallucinate details that are not in the reference. If there is empty space, leave it empty.
4. STRICTLY FORBIDDEN: Do NOT add, reveal, or invent any bulb, light socket, LED strip, or any internal light source component inside the shade — even when the lamp is OFF. The interior of the shade must remain as it appears in the reference image.`;

const PRODUCT_FIDELITY_BLOCK = `PRODUCT FIDELITY (strict):
- 100% Exact Copy: Match the reference image EXACTLY for: mount material and color, body color and finish, proportions, shape, and all hardware details.
- Zero Hallucination: Do not add any new parts, shapes, attachments, or internal components. Do not alter the silhouette or open/reveal the inside of the shade.
- GLASS SHADE RULE: The glass/acrylic shade must be rendered as a solid, opaque-looking shell — do NOT make it transparent to show interior components. Interior is always hidden.
- Material Accuracy: Preserve the exact reflections, brushed/polished textures, and glass finish.
- Shape Lock: The exact structural geometry must be preserved without any warping or mutation. The product shape in the output MUST be identical to the reference shape.
${TRUE_COMPOSITING}`;

const REFERENCE_INTRO = `[SUBJECT PRESERVATION: MAXIMUM STRICTNESS] I have provided a reference image of a product. Your ONLY job is to recreate this EXACT product in the requested scene. You are FORBIDDEN from altering the product's design, shape, dimensions, geometry, silhouette, or any features in any way. The product in your output MUST be a pixel-perfect recreation of the reference product — same shape, same proportions, same mount, same shade structure.`;

const COLOR_PRESERVATION = (color) => `COLOR RULE: The glass shade/body color should reflect the ${color} color tone — this means a tint/hue shift applied to the glass material only. DO NOT change the shape, structure, size, or mount of the product. The mount hardware color must exactly match the reference. The shade shape must be identical to the reference — only the glass color/tint changes.`;

const COMPOSITION_BASE = `Centered, 70% fill on solid #D7D7D7 background. Cast natural soft drop shadows on the background that match the lighting direction — realistic, photographic shadows, not flat or cartoony.`;

// Anti-artifact rendering instructions.
const RENDERING_QUALITY_BLOCK = `RENDERING QUALITY (strict):
- Studio lighting, physically accurate shadow falloff, sharp focus on all hardware details including canopy and mounting plate
- Subtle, realistic soft shadow where the fixture meets the ceiling, clean sharp mounting hardware, crisp product photography
- The area around the canopy and mounting plate stays perfectly clean and sharp — smooth uniform tonal shading, never fuzzy or painterly
- No grain, no blur, no watercolor effect, no pixelation, no halo, no smear, no plaster, no stucco, no speckle anywhere on the product or backdrop`;

// Hero placement per lamp type
const HERO_OFF_RULE = `HERO OFF CRITICAL RULES (read carefully before generating):
- The lamp is SWITCHED OFF. There is NO light emission, NO glow, NO illuminated diffuser.
- The glass shade appears exactly as in the reference but WITHOUT any internal glow.
- STRICTLY FORBIDDEN: Do NOT add, reveal, or make visible any bulb, LED, light socket, or internal component inside the shade. The shade interior must NOT become transparent or show anything inside it.
- The shade should appear as a solid matte/translucent shell with no emission — like an unlit glass sculpture.
- Every physical detail (shape, mount, hardware, shade structure) MUST be identical to the reference image. The ONLY difference from Hero ON is the absence of light/glow.`;

const HERO_PLACEMENT = {
  ceiling_light: { scene: "Photographed from slightly below at an upward angle, diffuser/bottom of lamp clearly visible. The canopy and mounting plate attach DIRECTLY into the seamless #D7D7D7 studio backdrop — there is NO ceiling surface rendered, no plaster, no stucco, no architectural ceiling material, no painted ceiling area around the mount. The mount is set against pure flat clean studio sweep, exactly like a Lumens/YLighting product catalog shot.", lighting: "Warm studio lighting.", on: "Lamp ON with warm glow from the diffuser.", off: `Lamp is OFF — no glow, no light emission, no visible bulb or internal components. ${HERO_OFF_RULE}` },
  table_lamp:    { scene: "Standing on an invisible surface, photographed straight on at eye level. Full lamp visible including base.", lighting: "Studio lighting.", on: "Lamp ON with warm glow through the shade.", off: `Lamp is OFF — no glow, no light emission, no visible bulb. ${HERO_OFF_RULE}` },
  wall_light:    { scene: "Show it mounted strictly flush against a wall, photographed straight on at eye level. DO NOT render any mounting hardware, plates, or brackets behind the product unless they are explicitly visible in the original reference. No glow on the wall surface.", lighting: "", on: "Lamp ON with warm glow spreading on the wall.", off: `Lamp is OFF — no glow on wall, no light emission, no visible bulb or internal component. ${HERO_OFF_RULE}` },
  pendant_light: { scene: "Hanging from above, photographed straight on at eye level. Cord, chain, or wire visible above the fixture.", lighting: "Studio lighting.", on: "Lamp ON with warm glow.", off: `Lamp is OFF — no glow, no visible bulb. ${HERO_OFF_RULE}` },
  floor_lamp:    { scene: "Standing on an invisible floor, photographed straight on at eye level. Full height visible.", lighting: "Studio lighting.", on: "Lamp ON with warm glow.", off: `Lamp is OFF — no glow, no visible bulb. ${HERO_OFF_RULE}` },
};
HERO_PLACEMENT.desk_lamp = HERO_PLACEMENT.table_lamp;

function buildHeroPrompt(lampType, color, isOn) {
  const p = HERO_PLACEMENT[lampType] || HERO_PLACEMENT.table_lamp;
  const lightLine = isOn ? p.on : p.off;
  const lightingPart = p.lighting ? ` ${p.lighting}` : "";
  return `${REFERENCE_INTRO}

${PRODUCT_FIDELITY_BLOCK}

${COLOR_PRESERVATION(color)} ${p.scene} ${COMPOSITION_BASE}${lightingPart} ${lightLine}

${RENDERING_QUALITY_BLOCK}`;
}

function buildCloseUpPrompt(color) {
  return `${REFERENCE_INTRO}

Show a macro close-up detail of the exact product in the reference image. #D7D7D7 background, shallow depth of field. 
CRITICAL RULE: DO NOT INVENT OR ADD ANY NEW MOUNTS, CLIPS, OR BRACKETS. You are strictly forbidden from adding any new geometric shapes or hardware. Just render the exact product closer to the camera.

${PRODUCT_FIDELITY_BLOCK}

${COLOR_PRESERVATION(color)}

${RENDERING_QUALITY_BLOCK}`;
}

// Lifestyle: 4 scene templates, deterministic per-color selection
const LIFESTYLE_TEMPLATES = [
  {
    name: "bedroom-low",
    setting: "Modern Scandinavian bedroom interior with soft textiles, calm neutral palette, and warm wood accents.",
    angle: "Camera positioned slightly low, just above bed-height, with a gentle upward angle.",
    lighting: "Soft natural daylight from a window on the left, warm ambient fill, subtle rim light.",
  },
  {
    name: "living-eye",
    setting: "Modern Scandinavian living room interior, low-profile sofa, layered textiles, warm wood floor.",
    angle: "Camera at standing eye-level, straight-on, balanced composition.",
    lighting: "Warm evening light, golden tones, the lamp's own warm glow as the primary light source.",
  },
  {
    name: "hallway-side",
    setting: "Modern Scandinavian hallway or entryway, minimalist with a single piece of furniture and a plant in the corner.",
    angle: "Camera at a slight side angle, two-thirds composition.",
    lighting: "Cool morning light, soft and diffused, neutral white balance.",
  },
  {
    name: "study-up",
    setting: "Modern Scandinavian study or home office, desk with a few curated objects, books and ceramics.",
    angle: "Camera looking up at a gentle angle, subject elevated within the frame.",
    lighting: "Ambient diffused light, even and calm, slightly cool color temperature with warm accents.",
  },
];

const LIFESTYLE_PLACEMENT = {
  ceiling_light: "The lamp from the reference is mounted on the ceiling, visible in the upper portion of the frame.",
  table_lamp:    "The lamp from the reference sits on an appropriate surface within the scene (side table, console, nightstand).",
  desk_lamp:     "The lamp from the reference sits on a desk or work surface within the scene.",
  wall_light:    "The lamp from the reference is wall-mounted in a natural decorative position within the scene.",
  pendant_light: "The lamp from the reference hangs from the ceiling with its cord or chain visible above.",
  floor_lamp:    "The lamp from the reference stands on the floor in a natural position within the scene.",
};

function hashColorName(name) {
  const s = String(name || "");
  let h = 0;
  for (let i = 0; i < s.length; i++) {
    h = ((h << 5) - h) + s.charCodeAt(i);
    h |= 0;
  }
  return Math.abs(h);
}

function pickLifestyleTemplate(colorName) {
  return LIFESTYLE_TEMPLATES[hashColorName(colorName) % LIFESTYLE_TEMPLATES.length];
}

function buildLifestylePrompt(lampType, colorName) {
  const t = pickLifestyleTemplate(colorName);
  const placement = LIFESTYLE_PLACEMENT[lampType] || LIFESTYLE_PLACEMENT.table_lamp;
  return `${REFERENCE_INTRO}

${t.setting}
${t.angle}
${t.lighting}

${placement} Lamp ON, atmospheric. 
CRITICAL SCALE RULE: YOU MUST ZOOM OUT THE CAMERA. The room should be expansive and the product must be rendered at a SMALL, realistic scale (occupying no more than 10-15% of the frame). DO NOT fill the frame with the product. It should look like a normal-sized light fixture in a spacious room.

${PRODUCT_FIDELITY_BLOCK}

${COLOR_PRESERVATION(colorName)}

${RENDERING_QUALITY_BLOCK}`;
}

function getHeroPrompt(templateKey, lampType, color) {
  const type = (lampType || "table_lamp").toLowerCase();
  if (templateKey === "close_up") return buildCloseUpPrompt(color);
  if (templateKey === "lifestyle") return buildLifestylePrompt(type, color);
  return buildHeroPrompt(type, color, templateKey === "hero_on");
}

// ============================================================================
// Reference helpers
// ============================================================================

const LIGHT_COLOR_TERMS = new Set([
  "warm light", "warm white", "cold white", "cool white", "neutral white",
  "3 light colours", "daylight", "natural light", "light",
]);

function isLightColor(name) {
  const lower = (name || "").toLowerCase().trim();
  if (LIGHT_COLOR_TERMS.has(lower)) return true;
  if (/[/\\] *light$/i.test(lower) || /^light *[/\\]/i.test(lower)) return true;
  return false;
}

function getRefsForColor(refsByColor, colorName) {
  if (!refsByColor || Object.keys(refsByColor).length === 0) return [];
  if (refsByColor[colorName]) return refsByColor[colorName];
  const lower = colorName.toLowerCase();
  for (const [key, val] of Object.entries(refsByColor)) {
    if (key.toLowerCase() === lower) return val;
  }
  for (const [key, val] of Object.entries(refsByColor)) {
    if (key.toLowerCase().includes(lower) || lower.includes(key.toLowerCase())) return val;
  }
  return refsByColor["__default__"] || [];
}

function buildReferencesBlock(refs) {
  if (!refs || refs.length === 0) return "";
  const lines = ["REFERENCES:"];
  refs.forEach((ref, i) => {
    const label = `Reference ${i + 1}`;
    let desc;
    if (ref.role === "style-anchor") {
      desc = `(${ref.type}, style anchor): use ONLY for camera angle, framing, lighting direction, shadow placement, and composition — IGNORE its product colors and details`;
    } else if (i === 0) {
      desc = `(PRIMARY, ${ref.type}): use as authoritative source for color, materials, mount style, and overall silhouette`;
    } else if (ref.type === "lifestyle") {
      desc = `(${ref.type}): use ONLY for understanding scale and proportion — IGNORE the background and environment`;
    } else if (ref.role === "secondary") {
      desc = `(${ref.type}): use for confirming mount details and side proportions`;
    } else if (ref.role === "detail") {
      desc = `(${ref.type}): use for hardware, texture, and material finish`;
    } else {
      desc = `(${ref.type}): additional reference for product details`;
    }
    lines.push(`- ${label} ${desc}`);
  });
  lines.push("");
  lines.push("CROSS-REFERENCING RULE: When references show conflicting details, follow Reference 1. Do not invent details not present in any reference.");
  return lines.join("\n");
}

function withReferencesBlock(refs, basePrompt) {
  if (!refs || refs.length <= 1) return basePrompt;
  return `${buildReferencesBlock(refs)}\n\n${basePrompt}`;
}

// ============================================================================
// Gemini image generation with multi-model retry
// ============================================================================

const compressForGemini = async (buf, isLifestyle = false) => {
  if (isLifestyle) {
    return sharp(buf)
      .resize(150, 150, { fit: "contain", background: { r: 215, g: 215, b: 215, alpha: 1 } })
      .extend({
        top: 437, bottom: 437, left: 437, right: 437,
        background: { r: 215, g: 215, b: 215, alpha: 1 }
      })
      .jpeg({ quality: 90 })
      .toBuffer();
  }
  return sharp(buf)
    .resize(1024, 1024, { fit: "contain", background: { r: 215, g: 215, b: 215, alpha: 1 } })
    .jpeg({ quality: 90 })
    .toBuffer();
};

const callGeminiImageModel = async (contents, requestOptions, tStart) => {
  let lastErr = null;
  const modelsToTry = [
    "gemini-3.1-flash-image-preview",          // Fast flash model
    "gemini-3.1-flash-image-preview",          // Retry flash
    "gemini-3-pro-image-preview",              // Fallback to Pro
    "gemini-3-pro-image-preview",              // Retry Pro
  ];
  
  for (let mi = 0; mi < modelsToTry.length; mi++) {
    const model = modelsToTry[mi];
    const prevModel = mi > 0 ? modelsToTry[mi - 1] : null;
    const isSameModel = prevModel === model;
    try {
      if (mi > 0) {
        const delayMs = isSameModel ? 20000 : 5000;
        const label = isSameModel ? `retry ${mi + 1}` : `Flash fallback (Pro overloaded)`;
        console.log(`[ai-lister:gemini] Waiting ${delayMs / 1000}s before ${label}...`);
        await new Promise(r => setTimeout(r, delayMs));
      }
      const config = { responseModalities: ["IMAGE"] };
      console.log(`[ai-lister:gemini] Calling ${model} [attempt ${mi + 1}/${modelsToTry.length}]...`);
      const stream = await gemini.models.generateContentStream({
        model,
        contents,
        config,
      }, requestOptions);

      let imageB64 = null;
      let firstChunkAt = null;
      let chunkCount = 0;
      let lastFinishReason = null;

      for await (const chunk of stream) {
        chunkCount += 1;
        if (firstChunkAt === null) firstChunkAt = Date.now() - tStart;
        const candidates = chunk?.candidates || [];
        if (candidates[0]?.finishReason) lastFinishReason = candidates[0].finishReason;
        const parts = candidates[0]?.content?.parts || [];
        for (const part of parts) {
          if (part?.inlineData?.data && !imageB64) {
            imageB64 = part.inlineData.data;
          }
        }
      }

      if (!imageB64) {
        throw new Error(`Gemini response contained no inline image (finish=${lastFinishReason ?? "n/a"})`);
      }

      console.log(
        `[ai-lister:gemini] OK (${model}) — elapsed=${Date.now() - tStart}ms (first chunk ${firstChunkAt}ms), chunks=${chunkCount}`,
      );
      return imageB64;
    } catch (err) {
      lastErr = err;
      const cause = err.cause ? ` | cause: ${err.cause.code ?? err.cause.message}` : "";
      console.warn(`[ai-lister:gemini] Model ${model} attempt ${mi + 1} failed: ${err.message}${cause}. ${mi < modelsToTry.length - 1 ? "Retrying..." : "All attempts exhausted."}`);
    }
  }
  throw lastErr;
};

// ============================================================================
// Image generation dispatch (Gemini / OpenAI)
// ============================================================================

const BG = { r: 215, g: 215, b: 215, alpha: 1 };
const MAX_RETRIES = 3;
const RETRY_DELAY_MS = 10000;

const editSingle = async (refBuffer, prompt) => {
  if (IMAGE_CONFIG.model === "dall-e-3" || IMAGE_CONFIG.model === "gpt-image-2") {
    const response = await openai.images.generate({
      model: IMAGE_CONFIG.model,
      prompt: prompt.substring(0, 4000),
      n: 1,
      size: "1024x1024",
      quality: IMAGE_CONFIG.quality || "high",
    });
    const d = response.data[0];
    const raw = d.b64_json ? Buffer.from(d.b64_json, "base64") : Buffer.from(await (await fetch(d.url)).arrayBuffer());
    return sharp(raw).resize(IMAGE_CONFIG.outputSize, IMAGE_CONFIG.outputSize).png().toBuffer();
  } else {
    const img = await sharp(refBuffer).resize(1024, 1024, { fit: "contain", background: BG }).png().toBuffer();
    const response = await openai.images.edit({
      model: IMAGE_CONFIG.model,
      image: await toFile(img, "reference.png", { type: "image/png" }),
      prompt,
      n: 1,
      size: IMAGE_CONFIG.size,
      quality: IMAGE_CONFIG.quality,
    });
    const d = response.data[0];
    const raw = d.b64_json ? Buffer.from(d.b64_json, "base64") : Buffer.from(await (await fetch(d.url)).arrayBuffer());
    return sharp(raw).resize(IMAGE_CONFIG.outputSize, IMAGE_CONFIG.outputSize).png().toBuffer();
  }
};

const editSingleGemini = async (refBuffer, prompt, isLifestyle = false) => {
  if (!gemini) {
    throw new Error("GEMINI_API_KEY is not set — cannot use provider 'gemini'");
  }
  const img = await compressForGemini(refBuffer, isLifestyle);
  const base64 = img.toString("base64");
  console.log(`[ai-lister:gemini] Reference image compressed: ${(img.length / 1024).toFixed(0)}KB`);

  const tStart = Date.now();
  const requestOptions = { timeout: 90000 };
  
  const contents = [
    { inlineData: { mimeType: "image/jpeg", data: base64 } },
    { text: prompt },
  ];
  
  const imageB64 = await callGeminiImageModel(contents, requestOptions, tStart);
  const raw = Buffer.from(imageB64, "base64");
  return sharp(raw).resize(IMAGE_CONFIG.outputSize, IMAGE_CONFIG.outputSize).png().toBuffer();
};

const generateGeminiNoRef = async (prompt) => {
  if (!gemini) {
    throw new Error("GEMINI_API_KEY is not set — cannot use provider 'gemini'");
  }
  const tStart = Date.now();
  const requestOptions = { timeout: 180000 };
  
  const contents = [{ text: prompt }];
  
  const imageB64 = await callGeminiImageModel(contents, requestOptions, tStart);
  const raw = Buffer.from(imageB64, "base64");
  return sharp(raw).resize(IMAGE_CONFIG.outputSize, IMAGE_CONFIG.outputSize).png().toBuffer();
};

const editSingleDispatch = (refBuffer, prompt, isLifestyle = false) =>
  IMAGE_CONFIG.provider === "gemini"
    ? editSingleGemini(refBuffer, prompt, isLifestyle)
    : editSingle(refBuffer, prompt);

const editMultiRef = async (refs, prompt, fallbackPrompt, isLifestyle = false) => {
  if (IMAGE_CONFIG.provider === "gemini") {
    // Gemini multi-ref: compress all refs and send as inline data
    const buffers = await Promise.all(refs.map((r) => fs.readFile(r.path)));
    try {
      const resized = await Promise.all(buffers.map((b) => compressForGemini(b, isLifestyle)));
      console.log(`[ai-lister:gemini] Multi-ref sizes: ${resized.map(b => (b.length/1024).toFixed(0)+'KB').join(', ')}`);
      
      const contents = resized.map((b) => ({
        inlineData: { mimeType: "image/jpeg", data: b.toString("base64") }
      }));
      contents.push({ text: prompt });

      const tStart = Date.now();
      const requestOptions = { timeout: 90000 };
      
      const imageB64 = await callGeminiImageModel(contents, requestOptions, tStart);
      const raw = Buffer.from(imageB64, "base64");
      return sharp(raw).resize(IMAGE_CONFIG.outputSize, IMAGE_CONFIG.outputSize).png().toBuffer();
    } catch (multiErr) {
      if (refs.length > 1 && fallbackPrompt) {
        console.warn(`[ai-lister] Multi-ref Gemini failed (${multiErr.message}) — falling back to primary ref only`);
        return editSingleGemini(buffers[0], fallbackPrompt, isLifestyle);
      }
      throw multiErr;
    }
  } else {
    // OpenAI multi-ref
    const buffers = await Promise.all(refs.map((r) => fs.readFile(r.path)));
    try {
      const resized = await Promise.all(buffers.map((b) =>
        sharp(b).resize(1024, 1024, { fit: "contain", background: BG }).png().toBuffer()
      ));
      const files = await Promise.all(resized.map((b, i) =>
        toFile(b, `ref-${i}.png`, { type: "image/png" })
      ));
      const response = await openai.images.edit({
        model: IMAGE_CONFIG.model,
        image: files.length === 1 ? files[0] : files,
        prompt,
        n: 1,
        size: IMAGE_CONFIG.size,
        quality: IMAGE_CONFIG.quality,
      });
      const d = response.data[0];
      const raw = d.b64_json ? Buffer.from(d.b64_json, "base64") : Buffer.from(await (await fetch(d.url)).arrayBuffer());
      return sharp(raw).resize(IMAGE_CONFIG.outputSize, IMAGE_CONFIG.outputSize).png().toBuffer();
    } catch (multiErr) {
      if (refs.length > 1 && fallbackPrompt) {
        console.warn(`[ai-lister] Multi-ref (${refs.length} images) failed (${multiErr.message}) — falling back to primary ref only`);
        return editSingleDispatch(buffers[0], fallbackPrompt, isLifestyle);
      }
      throw multiErr;
    }
  }
};

// ============================================================================
// Main Pipeline: generateAllImages
// ============================================================================

export async function generateAllImages(productData, lampDescription, outputDir, productTitle, referenceImageMap, onImage, referenceFilesByColor, shouldCancel, signal) {
  const allColors = productData.colors || [{ name: "default", hex: null }];
  const colors = allColors.filter((c) => !isLightColor(c.name));
  const effectiveColors = colors.length > 0 ? colors : allColors.slice(0, 1);
  const results = {};
  const titleSlug = sanitize(productTitle || "product");
  let imageCounter = 0;

  // Canonical multi-ref map
  let refsByColor = referenceFilesByColor;
  if (!refsByColor || Object.keys(refsByColor).length === 0) {
    refsByColor = {};
    for (const [colorName, p] of Object.entries(referenceImageMap || {})) {
      refsByColor[colorName] = [{
        path: p, url: null, role: "primary", type: "studio",
        detailConfidence: "high", linkSource: "legacy-single-ref",
      }];
    }
  }

  // Cross-color/cross-template reference paths
  let styleReferencePath = null;
  let closeUpMasterPath = null;
  let lifestyleMasterPath = null;
  const heroOnPathByColor = {};

  for (const color of effectiveColors) {
    results[color.name] = [];
    const colorDesc = color.hex ? `${color.name} (${color.hex})` : color.name;
    const colorRefs = getRefsForColor(refsByColor, color.name);

    console.log(`\n[ai-lister] ══════════════════════════════════════════════════════`);
    console.log(`[ai-lister] Processing "${color.name}" — ${colorRefs.length} reference(s)`);
    console.log(`[ai-lister] ══════════════════════════════════════════════════════`);

    for (const templateKey of IMAGE_ORDER) {
      if (shouldCancel && shouldCancel()) throw Object.assign(new Error("cancelled"), { code: "CANCELLED" });
      const template = IMAGE_TEMPLATES[templateKey];
      imageCounter++;
      const filename = `${titleSlug}-${imageCounter}.jpg`;

      try {
        let buffer;

        for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
          try {
            // Determine the effective reference set + base prompt
            let effectiveRefs = [];
            let basePrompt;
            let logSuffix = "";

            if (templateKey === "hero_on") {
              basePrompt = getHeroPrompt("hero_on", productData.lamp_type, color.name);
              if (colorRefs.length > 0) {
                effectiveRefs = [...colorRefs];
                // NOTE: Do NOT use another color's hero_on as style-anchor here.
                // Cross-color style anchoring causes the AI to merge product designs.
                // Each color must be generated independently from its own reference.
              }
            } else if (templateKey === "hero_off") {
              const heroOnRef = heroOnPathByColor[color.name];
              basePrompt = `This is an img2img generation. Your task: reproduce this EXACT product with the lamp switched OFF.

${HERO_OFF_RULE}

SHAPE PRESERVATION (CRITICAL):
- The product shape in your output MUST be a 100% identical replica of the reference image shape.
- Do NOT deform, widen, narrow, or alter the glass shade silhouette in any way.
- The glass shade should look like an unlit version of itself — same solid glass shell, just without any internal glow.
- Background: same solid #D7D7D7 as reference.
- Hardware (mount, screws, bracket): DO NOT add, remove, or alter any hardware. It must be 100% physically identical to the reference image.

${PRODUCT_FIDELITY_BLOCK}

${RENDERING_QUALITY_BLOCK}`;
              if (heroOnRef) {
                effectiveRefs = [{
                  path: heroOnRef, type: "studio", role: "primary",
                  detailConfidence: "high", linkSource: "self-hero-on",
                }];
              } else if (colorRefs.length > 0) {
                effectiveRefs = [...colorRefs];
                basePrompt = getHeroPrompt("hero_off", productData.lamp_type, color.name);
              }
            } else if (templateKey === "close_up") {
              basePrompt = getHeroPrompt("close_up", productData.lamp_type, color.name);
              if (colorRefs.length > 0) {
                effectiveRefs = [...colorRefs];
              }
            } else if (templateKey === "lifestyle") {
              basePrompt = getHeroPrompt("lifestyle", productData.lamp_type, color.name);
              if (colorRefs.length > 0) {
                effectiveRefs = [...colorRefs];
                // NOTE: Do NOT use another color's lifestyle image as style-anchor.
                // Cross-color lifestyle anchors cause product design bleeding between variants.
                // Each color must use only its own reference for product fidelity.
              }
            }

            if (templateKey === "close_up" && heroOnPathByColor[color.name]) {
              // 100% Zero-Hallucination Close-Up: Physically crop the perfectly generated Hero ON image
              const heroBuf = await fs.readFile(heroOnPathByColor[color.name]);
              buffer = await sharp(heroBuf)
                .extract({ left: 212, top: 212, width: 600, height: 600 })
                .resize(1024, 1024, { kernel: 'lanczos3' })
                .png()
                .toBuffer();
              console.log(`[ai-lister] ${templateKey} succeeded via physical zoom (Zero Hallucination) — ${color.name}`);
              break; // exit retry loop immediately
            }

            if (effectiveRefs.length > 0) {
              const fullPrompt = withReferencesBlock(effectiveRefs, basePrompt);
              const fallbackPrompt = basePrompt;
              const mode = effectiveRefs.length === 1 ? "single-ref" : `multi-ref (${effectiveRefs.length} images${logSuffix})`;
              console.log(`[ai-lister] Attempt ${attempt}/${MAX_RETRIES} — ${templateKey} ${mode} for ${color.name}`);
              if (effectiveRefs.length === 1) {
                const buf = await fs.readFile(effectiveRefs[0].path);
                buffer = await editSingleDispatch(buf, fullPrompt, templateKey === "lifestyle");
              } else {
                buffer = await editMultiRef(effectiveRefs, fullPrompt, fallbackPrompt, templateKey === "lifestyle");
              }
              console.log(`[ai-lister] ${templateKey} succeeded — ${color.name}`);
            } else {
              // No references — fall back to text-to-image
              console.log(`[ai-lister] Attempt ${attempt}/${MAX_RETRIES} — ${templateKey} generate (no ref) for ${color.name}`);
              const prompt = template.buildPrompt({ description: lampDescription }, colorDesc);
              if (IMAGE_CONFIG.provider === "gemini") {
                buffer = await generateGeminiNoRef(prompt);
              } else {
                const genResponse = await openai.images.generate({
                  model: IMAGE_CONFIG.model,
                  prompt,
                  n: 1,
                  size: IMAGE_CONFIG.size,
                  quality: IMAGE_CONFIG.quality,
                });
                const gd = genResponse.data[0];
                const raw = gd.b64_json ? Buffer.from(gd.b64_json, "base64") : Buffer.from(await (await fetch(gd.url)).arrayBuffer());
                buffer = await sharp(raw).resize(IMAGE_CONFIG.outputSize, IMAGE_CONFIG.outputSize).png().toBuffer();
              }
            }

            break; // success — exit retry loop
          } catch (retryErr) {
            console.warn(`[ai-lister] Attempt ${attempt}/${MAX_RETRIES} failed for ${color.name}/${templateKey}: ${retryErr.message}`);
            if (attempt < MAX_RETRIES) {
              console.warn(`[ai-lister] Retrying in ${RETRY_DELAY_MS / 1000}s...`);
              await new Promise((r) => setTimeout(r, RETRY_DELAY_MS));
            } else {
              throw retryErr;
            }
          }
        }

        // Save hero_on outputs
        if (templateKey === "hero_on") {
          if (styleReferencePath === null) {
            styleReferencePath = path.join(outputDir, "_style-master.png");
            await fs.writeFile(styleReferencePath, buffer);
            console.log(`[ai-lister] Saved style master: ${path.basename(styleReferencePath)}`);
          }
          const heroOnRef = path.join(outputDir, `_hero-on-${sanitize(color.name)}.png`);
          await fs.writeFile(heroOnRef, buffer);
          heroOnPathByColor[color.name] = heroOnRef;
        }

        // Save first color's close_up as master
        if (templateKey === "close_up" && closeUpMasterPath === null) {
          closeUpMasterPath = path.join(outputDir, "_close-up-master.png");
          await fs.writeFile(closeUpMasterPath, buffer);
          console.log(`[ai-lister] Saved close_up master: ${path.basename(closeUpMasterPath)}`);
        }

        // Save lifestyle master
        if (templateKey === "lifestyle" && lifestyleMasterPath === null) {
          lifestyleMasterPath = path.join(outputDir, "_lifestyle-master.png");
          await fs.writeFile(lifestyleMasterPath, buffer);
          console.log(`[ai-lister] Saved lifestyle master: ${path.basename(lifestyleMasterPath)}`);
        }

        // Convert to JPEG as final output
        const finalBuffer = await sharp(buffer).jpeg({ quality: 90 }).toBuffer();
        const filepath = path.join(outputDir, filename);
        await fs.writeFile(filepath, finalBuffer);

        const imageInfo = {
          type: templateKey,
          name: template.name,
          path: filepath,
          filename,
          base64: finalBuffer.toString("base64"),
        };

        results[color.name].push(imageInfo);
        if (onImage) onImage(color.name, imageInfo);

      } catch (error) {
        const status = error?.status ?? error?.response?.status ?? "unknown";
        const message = error?.error?.message ?? error?.message ?? String(error);
        console.error(`[ai-lister] ERROR ${color.name}/${templateKey} — HTTP ${status}: ${message}`);
        if (onImage) onImage(color.name, { type: templateKey, name: template.name, error: message });
      }

      // Inter-image cooldown — keeps us under Gemini rate limits
      await new Promise((r) => setTimeout(r, 5000));
    }
  }

  return results;
}

function sanitize(str) {
  return str.toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_|_$/g, "");
}
