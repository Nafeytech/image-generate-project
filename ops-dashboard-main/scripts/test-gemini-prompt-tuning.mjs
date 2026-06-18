// Three-way A/B/C test for Gemini image-gen latency.
// Same reference image, three prompt/config variations:
//   A) baseline ~1500-char prompt (full pipeline-style)
//   B) ~400-char prompt — essence only
//   C) same ~400-char prompt + thinkingConfig.thinkingBudget = 0
//
// Each test streams once, times the full call, saves the image so the
// operator can compare quality. Sequential with a small spacer between
// tests to keep us inside Tier 1 RPM (10 IPM).

import "dotenv/config";
import fs from "fs/promises";
import path from "path";
import sharp from "sharp";
import { GoogleGenAI } from "@google/genai";

const MODEL_ID = "gemini-3.1-flash-image-preview";
const REF_PATH =
  "data/ai-lister-runs/ai-lister-2026-05-07T15-06-06/reference-white.jpg";
const OUT_DIR = path.resolve("data");
const BG = { r: 215, g: 215, b: 215, alpha: 1 };
const BETWEEN_TESTS_MS = 12000;

// Test A — full pipeline-style prompt (mirrors buildHeroPrompt + RENDERING_QUALITY_BLOCK)
const PROMPT_A = `CRITICAL: This reference image shows exactly how this color variant should look. Copy it exactly as-is.

PRODUCT FIDELITY (strict):
- Match the reference image exactly for: mount material and color, body color and finish, proportions, all hardware details (screws, fasteners, joints), shade thickness, and overall silhouette
- Do not reinterpret, stylize, or "improve" the product
- The reference image is the source of truth for all product details
- Color must match the reference exactly, including subtle tonal variations

Do not modify any colors from what is shown in the reference. Every part must match the reference image colors precisely. Recreate this exact lamp from the reference image with all its details and materials. Show it mounted to the ceiling, photographed from slightly below looking up. The ceiling and mount point visible. Diffuser/bottom of lamp clearly visible. Centered, 70% fill on solid #D7D7D7 background. Cast natural soft drop shadows on the background that match the lighting direction. Warm studio lighting. Lamp ON with warm glow from the diffuser.

RENDERING QUALITY (strict):
- Studio lighting, physically accurate shadow falloff, sharp focus on all hardware details including canopy and mounting plate
- Subtle, realistic soft shadow where the fixture meets the ceiling, clean sharp mounting hardware, crisp product photography
- The area around the canopy and mounting plate stays perfectly clean and sharp — smooth uniform tonal shading, never fuzzy or painterly
- No grain, no blur, no watercolor effect, no pixelation, no halo, no smear, no plaster, no stucco, no speckle anywhere on the product or backdrop`;

// Test B — essence only, ~400 chars
const PROMPT_B = `Modern ceiling light fixture in white, mounted to a clean studio backdrop. Photographed from slightly below at eye level, lamp ON with warm glow from the diffuser. Centered, 70% frame fill, square 1:1 format. Solid #D7D7D7 background. Sharp focus on all hardware including canopy and mounting plate. Crisp product photography, studio lighting, no grain, no blur, no watercolor.`;

if (!process.env.GEMINI_API_KEY) {
  console.error("ERROR: GEMINI_API_KEY is not set");
  process.exit(1);
}

const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });

// Same preprocessing the pipeline does — applied once, reused for all tests.
const refRaw = await fs.readFile(path.resolve(REF_PATH));
const refPng = await sharp(refRaw)
  .resize(1024, 1024, { fit: "contain", background: BG })
  .png()
  .toBuffer();
const refB64 = refPng.toString("base64");
console.log(`[setup] reference: ${REF_PATH}`);
console.log(`[setup] preprocessed: 1024×1024 PNG, ${refPng.length} bytes`);
console.log("");

async function runTest(label, prompt, extraConfig = {}) {
  console.log("================================================");
  console.log(`TEST ${label}`);
  console.log("================================================");
  console.log(`[${label}] prompt length: ${prompt.length} chars`);
  console.log(`[${label}] config:        ${JSON.stringify(extraConfig)}`);

  const tStart = Date.now();
  let stream;
  try {
    stream = await ai.models.generateContentStream({
      model: MODEL_ID,
      contents: [
        { inlineData: { mimeType: "image/png", data: refB64 } },
        { text: prompt },
      ],
      config: { responseModalities: ["TEXT", "IMAGE"], ...extraConfig },
    });
  } catch (err) {
    const elapsed = Date.now() - tStart;
    console.error(`[${label}] STREAM OPEN FAILED after ${elapsed}ms — ${err?.message}`);
    console.error(`[${label}] cause: ${err?.cause?.message ?? err?.cause?.code ?? "n/a"}`);
    return { label, ok: false, elapsed, error: err?.message };
  }

  let firstChunkAt = null;
  let chunkCount = 0;
  let imageB64 = null;
  let imageMime = null;
  let lastFinishReason = null;
  let lastUsage = null;
  let collectedText = "";

  try {
    for await (const chunk of stream) {
      chunkCount += 1;
      if (firstChunkAt === null) firstChunkAt = Date.now() - tStart;
      const candidates = chunk?.candidates || [];
      if (candidates[0]?.finishReason) lastFinishReason = candidates[0].finishReason;
      if (chunk?.usageMetadata) lastUsage = chunk.usageMetadata;
      const parts = candidates[0]?.content?.parts || [];
      for (const part of parts) {
        if (part?.inlineData?.data && !imageB64) {
          imageB64 = part.inlineData.data;
          imageMime = part.inlineData.mimeType;
        } else if (typeof part?.text === "string") {
          collectedText += part.text;
        }
      }
    }
  } catch (err) {
    const elapsed = Date.now() - tStart;
    console.error(`[${label}] STREAM READ FAILED after ${elapsed}ms — ${err?.message}`);
    return { label, ok: false, elapsed, error: err?.message };
  }

  const elapsed = Date.now() - tStart;
  console.log(`[${label}] elapsed:       ${elapsed}ms (${(elapsed / 1000).toFixed(2)}s)`);
  console.log(`[${label}] first chunk:   ${firstChunkAt}ms`);
  console.log(`[${label}] chunks:        ${chunkCount}`);
  console.log(`[${label}] finishReason:  ${lastFinishReason ?? "n/a"}`);
  console.log(`[${label}] usage:         ${JSON.stringify(lastUsage ?? null)}`);
  if (collectedText) console.log(`[${label}] text:          ${JSON.stringify(collectedText.slice(0, 120))}`);

  if (!imageB64) {
    console.error(`[${label}] NO IMAGE in response`);
    return { label, ok: false, elapsed, promptLen: prompt.length };
  }

  const rawImg = Buffer.from(imageB64, "base64");
  const finalImg = await sharp(rawImg).resize(1200, 1200).png().toBuffer();
  const outPath = path.join(OUT_DIR, `test-output-${label}.png`);
  await fs.writeFile(outPath, finalImg);
  console.log(`[${label}] saved:         ${outPath} (${finalImg.length} bytes)`);
  console.log("");

  return {
    label,
    ok: true,
    elapsed,
    firstChunkAt,
    promptLen: prompt.length,
    imageBytes: rawImg.length,
    imageMime,
    finishReason: lastFinishReason,
    usage: lastUsage,
    outPath,
  };
}

const results = [];
results.push(await runTest("A", PROMPT_A));
await new Promise((r) => setTimeout(r, BETWEEN_TESTS_MS));
results.push(await runTest("B", PROMPT_B));
await new Promise((r) => setTimeout(r, BETWEEN_TESTS_MS));
results.push(await runTest("C", PROMPT_B, { thinkingConfig: { thinkingBudget: 0 } }));

console.log("");
console.log("================================================");
console.log("SUMMARY");
console.log("================================================");
console.log("test │ prompt │ elapsed   │ first chunk │ bytes   │ finish");
console.log("─────┼────────┼───────────┼─────────────┼─────────┼────────");
for (const r of results) {
  if (!r.ok) {
    console.log(
      `${r.label.padEnd(4)} │ ${String(r.promptLen ?? "?").padStart(6)} │ ${String(r.elapsed).padStart(7)}ms │ FAILED      │         │ ${r.error ?? "no img"}`,
    );
    continue;
  }
  console.log(
    `${r.label.padEnd(4)} │ ${String(r.promptLen).padStart(6)} │ ${String(r.elapsed).padStart(7)}ms │ ${String(r.firstChunkAt).padStart(9)}ms │ ${String(r.imageBytes).padStart(7)} │ ${r.finishReason}`,
  );
}
console.log("");
const speedup = results[0]?.ok && results[2]?.ok
  ? ((results[0].elapsed - results[2].elapsed) / results[0].elapsed * 100).toFixed(1)
  : null;
if (speedup !== null) {
  console.log(`A → C speedup: ${speedup}% (${(results[0].elapsed / 1000).toFixed(1)}s → ${(results[2].elapsed / 1000).toFixed(1)}s)`);
}
