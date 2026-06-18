// AI Lister content-generator — turns scraped product data into the
// final title / description_html / SEO meta / specs payload that the
// Shopify uploader expects. Two Claude calls per run:
//   1. generateContent          — title + description + SEO + specs
//   2. generateLampDescription  — short visual description used by
//                                 the image-generator's prompts.
//
// Migrated from automations/lamp-listing-pipeline. Pipeline behaviour
// (model, prompts, retry policy, JSON parsing) is unchanged — only
// log prefix and import paths were touched in Phase 1.

import { generateText } from "../../lib/claude-wrapper.js";
import {
  CONTENT_GENERATION_PROMPT,
  LAMP_DESCRIPTION_PROMPT,
} from "./prompts/content-templates.js";

const MAX_RETRIES = 3;
const RETRY_DELAY_MS = 5000;

function isAbort(err) {
  if (!err) return false;
  if (err.name === "AbortError") return true;
  if (typeof err.message === "string" && /abort/i.test(err.message)) return true;
  return false;
}

async function callGeminiWithRetry(label, options, signal) {
  let lastErr;
  const textModels = ["claude-sonnet-4-6"];

  for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
    if (signal?.aborted) {
      const err = new Error("aborted");
      err.name = "AbortError";
      throw err;
    }
    const startedAt = Date.now();
    console.log(`[ai-lister:claude] ${label} — attempt ${attempt}/${MAX_RETRIES}...`);
    try {
      const response = await generateText({
        ...options,
        model: options.model || "claude-sonnet-4-6",
      });
      if (!response || typeof response.text !== "string" || !response.text.trim()) {
        throw new Error(`Claude returned empty or undefined text (text: ${typeof response?.text})`);
      }
      const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1);
      console.log(`[ai-lister:claude] ${label} — succeeded in ${elapsed}s`);
      return response;
    } catch (err) {
      const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1);
      console.warn(`[ai-lister:claude] ${label} — attempt ${attempt} failed after ${elapsed}s: ${err.message}`);
      lastErr = err;
      if (isAbort(err) || signal?.aborted) throw err;
      if (attempt < MAX_RETRIES) {
        console.warn(`[ai-lister:claude] Retrying in ${RETRY_DELAY_MS / 1000}s...`);
        await new Promise((r) => setTimeout(r, RETRY_DELAY_MS));
      }
    }
  }
  throw lastErr;
}

function slimForContent(productData) {
  const { image_urls, main_image_url, colorImageMap, source_url, ...slim } = productData;
  return slim;
}

export async function generateContent(productData, signal) {
  const response = await callGeminiWithRetry("generateContent", {
    model: "claude-sonnet-4-6",
    maxTokens: 4000,
    systemInstruction: CONTENT_GENERATION_PROMPT,
    prompt: `Generate unique product content:\n\n${JSON.stringify(slimForContent(productData), null, 2)}`,
    responseMimeType: "application/json",
  }, signal);

  const text = response.text;
  const jsonStart = text.indexOf("{");
  const jsonEnd = text.lastIndexOf("}");
  
  if (jsonStart !== -1) {
    const actualEnd = jsonEnd === -1 ? text.length : jsonEnd + 1;
    let jsonSlice = text.slice(jsonStart, actualEnd);
    
    try {
      return JSON.parse(jsonSlice);
    } catch (parseErr) {
      console.warn(`[ai-lister:content] JSON parse failed, attempting repair. Error: ${parseErr.message}`);
      const repaired = repairTruncatedJson(jsonSlice);
      try {
        return JSON.parse(repaired);
      } catch (repairErr) {
        throw new Error(`Claude content returned malformed JSON even after repair: ${repairErr.message}`);
      }
    }
  } else {
    throw new Error("No JSON object found in Gemini content response");
  }
}

export async function generateLampDescription(productData, signal) {
  const response = await callGeminiWithRetry("generateLampDescription", {
    maxTokens: 1000,
    model: "claude-sonnet-4-6",
    prompt: LAMP_DESCRIPTION_PROMPT + JSON.stringify(slimForContent(productData), null, 2),
  }, signal);

  return response.text.trim().replace(/^["']|["']$/g, "");
}

function repairTruncatedJson(json) {
  let text = json.trim();
  let inString = false;
  let isEscaped = false;
  const stack = [];

  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (inString) {
      if (isEscaped) {
        isEscaped = false;
      } else if (char === '\\') {
        isEscaped = true;
      } else if (char === '"') {
        inString = false;
      }
    } else {
      if (char === '"') {
        inString = true;
      } else if (char === '{') {
        stack.push('}');
      } else if (char === '[') {
        stack.push(']');
      } else if (char === '}') {
        if (stack[stack.length - 1] === '}') stack.pop();
      } else if (char === ']') {
        if (stack[stack.length - 1] === ']') stack.pop();
      }
    }
  }

  // Auto-heal unclosed string first
  if (inString) {
    text += '"';
  }

  // Auto-heal unclosed braces and brackets
  while (stack.length > 0) {
    text += stack.pop();
  }

  return text;
}

