import 'dotenv/config';
import { GoogleGenAI } from "@google/genai";

let _client = null;

function getClient() {
  if (_client) return _client;
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error("GEMINI_API_KEY is not set in your .env file.");
  }
  _client = new GoogleGenAI({ apiKey });
  return _client;
}

export async function generateText({ systemInstruction, prompt, model = "gemini-2.5-flash", maxTokens = 2000, responseMimeType }) {
  const client = getClient();
  const config = {};
  
  if (maxTokens) config.maxOutputTokens = maxTokens;
  if (systemInstruction) config.systemInstruction = systemInstruction;
  if (responseMimeType) config.responseMimeType = responseMimeType;

  // Never fallback to gemini-2.5-pro as it is returning empty text (MAX_TOKENS) and stalling the pipeline.
  // Instead, just retry the same model.
  const modelChain = [model];

  let lastErr = null;
  const maxAttempts = 5;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    // Rotate through fallback models on later attempts
    const currentModel = modelChain[Math.min(attempt - 1, modelChain.length - 1)];

    try {
      const response = await client.models.generateContent({
        model: currentModel,
        contents: prompt,
        config: config
      }, { timeout: 60000 });

      if (response.candidates?.length > 0) {
        const cand = response.candidates[0];
        if (cand.finishReason && cand.finishReason !== "STOP") {
          console.warn(`[gemini-wrapper] Warning: Generation finished with reason: ${cand.finishReason}`);
        }
      } else {
        console.warn("[gemini-wrapper] Warning: No candidates returned in Gemini response!");
      }

      let extractedText = response.text;
      if (!extractedText && response.candidates?.length > 0) {
        extractedText = response.candidates[0]?.content?.parts?.[0]?.text || "";
      }

      if (!extractedText || typeof extractedText !== "string" || !extractedText.trim()) {
        throw new Error(`Model ${currentModel} returned empty text (finishReason: ${response.candidates?.[0]?.finishReason})`);
      }

      return {
        text: extractedText,
        usage: {
          input_tokens: response.usageMetadata?.promptTokenCount || 0,
          output_tokens: response.usageMetadata?.candidatesTokenCount || 0,
          cache_creation_input_tokens: 0,
          cache_read_input_tokens: 0
        }
      };
    } catch (err) {
      lastErr = err;
      const errMsg = err.message || "";
      const is503     = errMsg.includes("503") || errMsg.includes("UNAVAILABLE") || errMsg.includes("high demand");
      const isTimeout = errMsg.includes("fetch failed") || err.cause?.code === "UND_ERR_CONNECT_TIMEOUT";
      const isEmptyText = errMsg.includes("empty text");
      const isRetryable = is503 || isTimeout || isEmptyText;

      if (isRetryable && attempt < maxAttempts) {
        // Exponential backoff: 2s, 4s, 8s, 16s
        const delay = Math.min(2000 * Math.pow(2, attempt - 1), 16000);
        console.warn(`[gemini-wrapper] ${is503 ? "503 overload" : "timeout"} on ${currentModel} (attempt ${attempt}/${maxAttempts}). Retrying with ${modelChain[Math.min(attempt, modelChain.length - 1)]} in ${delay / 1000}s...`);
        await new Promise(r => setTimeout(r, delay));
        continue;
      }

      console.error(`[gemini-wrapper] Gemini error after ${attempt} attempts: ${err.message}`);
      if (err.cause) console.error(`[gemini-wrapper] Cause: ${err.cause.message} | code=${err.cause.code}`);
      throw err;
    }
  }
  throw lastErr;
}

