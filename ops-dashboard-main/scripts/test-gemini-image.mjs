// Single-template smoke test for the migrated editSingleGemini.
//
// Mirrors exactly what image-generator.js will do for ONE template
// (hero_on for a ceiling light): pre-resize the reference to 1024×1024
// on a #D7D7D7 backdrop, ship it inline as base64, stream the response,
// extract the image, save it. No retry, no pipeline machinery.
//
// Usage: node scripts/test-gemini-image.mjs [referencePath]

import "dotenv/config";
import fs from "fs/promises";
import path from "path";
import sharp from "sharp";
import { GoogleGenAI } from "@google/genai";

const MODEL_ID = "gemini-3.1-flash-image-preview";
const DEFAULT_REF =
  "data/ai-lister-runs/ai-lister-2026-05-07T15-06-06/reference-white.jpg";
const OUT_PATH = path.resolve("data/test-output.png");
const BG = { r: 215, g: 215, b: 215, alpha: 1 };

// Mirrors what buildHeroPrompt + RENDERING_QUALITY_BLOCK produce in
// image-generator.js for a hero_on shot of a ceiling light.
const PROMPT = `CRITICAL: This reference image shows exactly how this color variant should look. Copy it exactly as-is.

PRODUCT FIDELITY (strict):
- Match the reference image exactly for: mount material and color, body color and finish, proportions, all hardware details (screws, fasteners, joints), shade thickness, and overall silhouette
- Do not reinterpret, stylize, or "improve" the product
- The reference image is the source of truth for all product details
- Color must match the reference exactly, including subtle tonal variations

Do not modify any colors from what is shown in the reference. Every part must match the reference image colors precisely. Recreate this exact lamp from the reference image with all its details and materials. Photographed from slightly below at an upward angle, diffuser/bottom of lamp clearly visible. The canopy and mounting plate attach DIRECTLY into the seamless #D7D7D7 studio backdrop — there is NO ceiling surface rendered, no plaster, no stucco, no architectural ceiling material, no painted ceiling area around the mount. The mount is set against pure flat clean studio sweep, exactly like a Lumens/YLighting product catalog shot. Centered, 70% fill on solid #D7D7D7 background. Cast natural soft drop shadows on the background that match the lighting direction. Warm studio lighting. Lamp ON with warm glow from the diffuser.

RENDERING QUALITY (strict):
- Studio lighting, physically accurate shadow falloff, sharp focus on all hardware details including canopy and mounting plate
- Subtle, realistic soft shadow where the fixture meets the ceiling, clean sharp mounting hardware, crisp product photography
- The area around the canopy and mounting plate stays perfectly clean and sharp — smooth uniform tonal shading, never fuzzy or painterly
- No grain, no blur, no watercolor effect, no pixelation, no halo, no smear, no plaster, no stucco, no speckle anywhere on the product or backdrop`;

const refPath = process.argv[2] || DEFAULT_REF;

if (!process.env.GEMINI_API_KEY) {
  console.error("ERROR: GEMINI_API_KEY is not set");
  process.exit(1);
}

const absRef = path.isAbsolute(refPath) ? refPath : path.resolve(refPath);
console.log(`[test] reference:    ${absRef}`);
const refBuffer = await fs.readFile(absRef);
console.log(`[test] ref bytes:    ${refBuffer.length}`);

// Same preprocessing editSingleGemini does inside the pipeline.
const img = await sharp(refBuffer)
  .resize(1024, 1024, { fit: "contain", background: BG })
  .png()
  .toBuffer();
const base64 = img.toString("base64");
console.log(`[test] preprocessed: 1024×1024 PNG, ${img.length} bytes (${base64.length} b64 chars)`);
console.log(`[test] model:        ${MODEL_ID}`);
console.log(`[test] prompt size:  ${PROMPT.length} chars`);
console.log("");

const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });

console.log(`[test] >>> opening stream at ${new Date().toISOString()}`);
const tStart = Date.now();

let stream;
try {
  stream = await ai.models.generateContentStream({
    model: MODEL_ID,
    contents: [
      { inlineData: { mimeType: "image/png", data: base64 } },
      { text: PROMPT },
    ],
    config: {
      responseModalities: ["TEXT", "IMAGE"],
      thinkingConfig: { thinkingBudget: 0 },
    },
  });
} catch (err) {
  const elapsed = Date.now() - tStart;
  console.error(`[test] <<< stream open FAILED after ${elapsed}ms`);
  console.error("[test] type:    ", err?.constructor?.name);
  console.error("[test] message: ", err?.message);
  console.error("[test] cause:   ", err?.cause?.code ?? err?.cause?.message ?? err?.cause);
  process.exit(2);
}

const tStreamOpen = Date.now() - tStart;
console.log(`[test] <<< stream open after ${tStreamOpen}ms`);

let firstChunkAt = null;
let chunkCount = 0;
let imageB64 = null;
let imageMime = null;
let collectedText = "";
let lastFinishReason = null;
let lastUsage = null;

try {
  for await (const chunk of stream) {
    chunkCount += 1;
    if (firstChunkAt === null) {
      firstChunkAt = Date.now() - tStart;
      console.log(`[test] first chunk after ${firstChunkAt}ms`);
    }
    const candidates = chunk?.candidates || [];
    const parts = candidates[0]?.content?.parts || [];
    if (candidates[0]?.finishReason) lastFinishReason = candidates[0].finishReason;
    if (chunk?.usageMetadata) lastUsage = chunk.usageMetadata;
    for (const part of parts) {
      if (part?.inlineData?.data) {
        imageB64 = part.inlineData.data;
        imageMime = part.inlineData.mimeType;
      } else if (typeof part?.text === "string") {
        collectedText += part.text;
      }
    }
  }
} catch (err) {
  const elapsed = Date.now() - tStart;
  console.error(`[test] <<< stream READ failed after ${elapsed}ms`);
  console.error("[test] type:    ", err?.constructor?.name);
  console.error("[test] message: ", err?.message);
  console.error("[test] cause:   ", err?.cause?.code ?? err?.cause?.message ?? err?.cause);
  process.exit(3);
}

const tTotal = Date.now() - tStart;
console.log("");
console.log("================================================");
console.log("STREAM COMPLETE");
console.log("================================================");
console.log(`[test] stream open:           ${tStreamOpen}ms`);
console.log(`[test] first chunk:           ${firstChunkAt ?? "n/a"}ms`);
console.log(`[test] total elapsed:         ${tTotal}ms (${(tTotal / 1000).toFixed(2)}s)`);
console.log(`[test] chunks:                ${chunkCount}`);
console.log(`[test] finishReason:          ${lastFinishReason ?? "n/a"}`);
console.log(`[test] usage:                 ${JSON.stringify(lastUsage ?? null)}`);
console.log(`[test] text:                  ${JSON.stringify(collectedText)}`);
console.log(`[test] image present:         ${imageB64 ? "YES" : "NO"}`);

if (!imageB64) {
  console.error("[test] FAILED — stream finished without an inline image");
  process.exit(4);
}

const rawImg = Buffer.from(imageB64, "base64");
console.log(`[test] image mime:            ${imageMime}`);
console.log(`[test] image bytes:           ${rawImg.length}`);

// Same downstream resize editSingleGemini does (IMAGE_CONFIG.outputSize = 1200).
const finalImg = await sharp(rawImg).resize(1200, 1200).png().toBuffer();
await fs.mkdir(path.dirname(OUT_PATH), { recursive: true });
await fs.writeFile(OUT_PATH, finalImg);
console.log(`[test] saved to:              ${OUT_PATH} (${finalImg.length} bytes after resize)`);
console.log(`[test] DONE — ${(tTotal / 1000).toFixed(2)}s`);
