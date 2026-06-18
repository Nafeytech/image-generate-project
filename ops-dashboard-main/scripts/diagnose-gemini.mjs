// Two-test Gemini diagnostic. No pipeline touches.
//
// Test 1: list models — does my API key see gemini-3.1-flash-image-preview?
// Test 2: text smoke test on gemini-2.5-flash — is auth + endpoint healthy?
//
// Each test prints elapsed time + outcome so we can tell network hangs
// apart from API rejections.

import "dotenv/config";
import { GoogleGenAI } from "@google/genai";

if (!process.env.GEMINI_API_KEY) {
  console.error("ERROR: GEMINI_API_KEY is not set");
  process.exit(1);
}

const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });

// -------- Test 1: list models --------
console.log("================================================");
console.log("TEST 1: ai.models.list()");
console.log("================================================");
const t1Start = Date.now();
try {
  const pager = await ai.models.list();
  const t1Elapsed = Date.now() - t1Start;
  console.log(`[test1] OK after ${t1Elapsed}ms`);

  const all = [];
  for await (const m of pager) {
    all.push(m);
  }
  console.log(`[test1] total models visible: ${all.length}`);

  const imageModels = all.filter((m) => {
    const name = (m?.name || "").toLowerCase();
    return name.includes("image");
  });

  console.log("");
  console.log(`[test1] models containing "image" (${imageModels.length}):`);
  for (const m of imageModels) {
    console.log(`  - ${m.name}`);
    if (m.supportedActions || m.supportedGenerationMethods) {
      console.log(
        `      supported: ${JSON.stringify(m.supportedActions || m.supportedGenerationMethods)}`,
      );
    }
  }

  const exactMatch = all.find((m) =>
    (m?.name || "").endsWith("gemini-3.1-flash-image-preview"),
  );
  console.log("");
  console.log(
    `[test1] gemini-3.1-flash-image-preview present: ${exactMatch ? "YES" : "NO"}`,
  );
  if (exactMatch) {
    console.log(`[test1] full model info:`);
    console.log(JSON.stringify(exactMatch, null, 2));
  }

  console.log("");
  console.log(`[test1] all model names (first 50):`);
  for (const m of all.slice(0, 50)) {
    console.log(`  - ${m.name}`);
  }
  if (all.length > 50) {
    console.log(`  ...and ${all.length - 50} more`);
  }
} catch (err) {
  const t1Elapsed = Date.now() - t1Start;
  console.error(`[test1] FAILED after ${t1Elapsed}ms`);
  console.error(`[test1] type:    ${err?.constructor?.name}`);
  console.error(`[test1] status:  ${err?.status ?? err?.response?.status}`);
  console.error(`[test1] message: ${err?.message}`);
  console.error(`[test1] cause:   ${err?.cause ?? "n/a"}`);
}

// -------- Test 2: text smoke test on gemini-2.5-flash --------
console.log("");
console.log("================================================");
console.log("TEST 2: text-only generateContent on gemini-2.5-flash");
console.log("================================================");
const t2Start = Date.now();
try {
  const response = await ai.models.generateContent({
    model: "gemini-2.5-flash",
    contents: ["Hello, what is 2+2? Answer in one short sentence."],
  });
  const t2Elapsed = Date.now() - t2Start;
  console.log(`[test2] OK after ${t2Elapsed}ms (${(t2Elapsed / 1000).toFixed(2)}s)`);

  const candidates = response?.candidates || [];
  const usage = response?.usageMetadata;
  const finishReason = candidates[0]?.finishReason;
  const parts = candidates[0]?.content?.parts || [];
  const text = parts.map((p) => p?.text).filter(Boolean).join(" ");

  console.log(`[test2] finishReason: ${finishReason ?? "n/a"}`);
  console.log(`[test2] usage:        ${JSON.stringify(usage ?? null)}`);
  console.log(`[test2] text reply:   ${JSON.stringify(text)}`);
} catch (err) {
  const t2Elapsed = Date.now() - t2Start;
  console.error(`[test2] FAILED after ${t2Elapsed}ms (${(t2Elapsed / 1000).toFixed(2)}s)`);
  console.error(`[test2] type:    ${err?.constructor?.name}`);
  console.error(`[test2] status:  ${err?.status ?? err?.response?.status}`);
  console.error(`[test2] message: ${err?.message}`);
  console.error(`[test2] cause:   ${err?.cause?.code ?? err?.cause?.message ?? err?.cause ?? "n/a"}`);
}

console.log("");
console.log("================================================");
console.log("DIAGNOSTIC SUMMARY");
console.log("================================================");
