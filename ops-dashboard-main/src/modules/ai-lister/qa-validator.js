// Lightweight QA-pass: send (reference, generated) to Gemini vision
// and ask "does the output faithfully reproduce the product, and is
// it webshop-quality?". Returns a structured verdict that the UI
// surfaces as a ⚠️ badge. No auto-retry in this phase — operator
// reviews the flagged tiles manually.
//
// On any error (API down, rate-limit, malformed JSON, etc.) the
// validator returns { ok: true, score: null, issues: [], error:
// "..." }. We never fail the pipeline on QA errors — quality info
// is best-effort, not a gate.

import { GoogleGenAI } from "@google/genai";

const QA_SYSTEM_PROMPT = `You are a quality-control reviewer for AI-generated product photography for a high-end online lighting retailer.

You receive two images:
1. The REFERENCE — a clean isolated photograph of the lamp on a studio backdrop
2. The GENERATED OUTPUT — an AI-rendered version meant for the retailer's product page

Compare the GENERATED OUTPUT to the REFERENCE and judge whether it is webshop-quality. Be strict but fair.

Return ONLY a JSON object with this exact shape:

{
  "score": <integer 0-10, where 10 = indistinguishable from a real premium retailer photo, 0 = unusable>,
  "ok": <true if score >= 7 AND no critical issues, otherwise false>,
  "issues": [<short string descriptions of any visible problems>]
}

Issues to flag:
- Bulb / diffuser shape distortion (oval, egg-shaped, asymmetric, larger or smaller than reference)
- Design changes (extra hardware, missing seams, modified canopy, redesigned shade curve)
- Visible artifacts (grain, noise, dither, blobs, swirls, rings inside frosted glass)
- Backdrop problems (stucco texture, plaster, speckle, fuzzy shadow blobs in wrong positions, multiple shadows)
- Color drift from reference
- Wrong proportions or framing
- Floating-without-grounding look (acceptable for ceiling fixtures, NOT a critical issue)

Do NOT flag:
- Minor framing differences (~5-10% drift is acceptable for independent generations)
- Lighting differences if both look studio-quality
- Glow on/off difference (this is intentional)`;

const QA_USER_PROMPT_FOR = (templateKey, color) =>
  `Template: ${templateKey} (${templateKey === "hero_on" ? "lamp ON, hero shot" : templateKey === "hero_off" ? "lamp OFF, hero shot" : templateKey === "close_up" ? "close-up material detail" : "lifestyle interior scene"})
Color variant: ${color || "default"}

Compare the generated output (second image) to the reference (first image). Return ONLY the JSON verdict.`;

/**
 * Validate an AI-generated image against its reference.
 *
 * Returns { ok, score, issues, error? }. Never throws.
 */
export async function validateGeneratedImage({
  generatedBuffer,
  referenceBuffer,
  templateKey,
  color,
}) {
  if (!generatedBuffer || !referenceBuffer) {
    return { ok: true, score: null, issues: [], error: "missing buffer" };
  }
  if (!process.env.GEMINI_API_KEY) {
    return { ok: true, score: null, issues: [], error: "GEMINI_API_KEY missing" };
  }

  let text = "";
  try {
    const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
    const response = await ai.models.generateContent({
      model: "gemini-2.5-flash",
      contents: [
        { inlineData: { mimeType: "image/png", data: referenceBuffer.toString("base64") } },
        { inlineData: { mimeType: "image/png", data: generatedBuffer.toString("base64") } },
        { text: QA_USER_PROMPT_FOR(templateKey, color) },
      ],
      config: {
        systemInstruction: QA_SYSTEM_PROMPT,
        maxOutputTokens: 400,
      },
    });
    text = response.text || "";
  } catch (err) {
    console.warn(`[ai-lister:qa] Gemini vision call failed: ${err.message}`);
    return { ok: true, score: null, issues: [], error: err.message };
  }

  const cleaned = text.replace(/^```(?:json)?\s*/i, "").replace(/```\s*$/i, "").trim();

  let verdict;
  try {
    verdict = JSON.parse(cleaned);
  } catch (err) {
    console.warn(`[ai-lister:qa] non-JSON response: ${cleaned.slice(0, 200)}`);
    return { ok: true, score: null, issues: [], error: `parse error: ${err.message}` };
  }

  const score = Number.isFinite(verdict.score) ? Math.max(0, Math.min(10, verdict.score)) : null;
  const issues = Array.isArray(verdict.issues) ? verdict.issues.map((i) => String(i)).filter(Boolean) : [];
  const ok = verdict.ok === true && (score === null || score >= 7);
  return { ok, score, issues };
}
