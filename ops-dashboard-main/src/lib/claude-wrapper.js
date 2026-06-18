import Anthropic from '@anthropic-ai/sdk';
import 'dotenv/config';

let _client = null;

function getClient() {
  if (_client) return _client;
  const apiKey = process.env.ANTHROPIC_API_KEY;
  if (!apiKey) {
    throw new Error("ANTHROPIC_API_KEY is not set in your .env file.");
  }
  _client = new Anthropic({ apiKey });
  return _client;
}

export async function generateText({ systemInstruction, prompt, model = "claude-sonnet-4-6", maxTokens = 8192, responseMimeType }) {
  const client = getClient();
  
  const messages = [];
  
  // Claude usually handles JSON output better when it's explicitly told in the prompt
  let finalPrompt = prompt;
  if (responseMimeType === "application/json" && !finalPrompt.toLowerCase().includes("json") && (!systemInstruction || !systemInstruction.toLowerCase().includes("json"))) {
    finalPrompt += "\n\nPlease output ONLY valid JSON format. Do not include markdown formatting or explanations.";
  }
  
  messages.push({ role: "user", content: finalPrompt });

  let lastErr = null;
  const maxAttempts = 3;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const response = await client.messages.create({
        model: model,
        max_tokens: Math.min(maxTokens || 4096, 8192),
        system: systemInstruction || undefined,
        messages: messages,
      });

      let extractedText = response.content[0]?.text || "";

      if (!extractedText.trim()) {
        throw new Error(`Claude returned empty text`);
      }

      // If Claude wrapped the output in markdown code blocks, strip them robustly
      if (responseMimeType === "application/json") {
        extractedText = extractedText.trim();
        const jsonMatch = extractedText.match(/```(?:json)?\s*([\s\S]*?)\s*```/i);
        if (jsonMatch && jsonMatch[1]) {
          extractedText = jsonMatch[1].trim();
        }
      }

      return {
        text: extractedText,
        usage: {
          input_tokens: response.usage?.input_tokens || 0,
          output_tokens: response.usage?.output_tokens || 0
        }
      };
    } catch (err) {
      lastErr = err;
      const errMsg = err.message || "";
      const isRateLimit = errMsg.includes("429") || errMsg.includes("rate limit") || errMsg.includes("overloaded_error");
      const isTimeout = errMsg.includes("timeout") || errMsg.includes("fetch failed");

      if ((isRateLimit || isTimeout) && attempt < maxAttempts) {
        const delay = Math.min(2000 * Math.pow(2, attempt - 1), 8000);
        console.warn(`[claude-wrapper] Retryable error on attempt ${attempt}. Retrying in ${delay / 1000}s...`);
        await new Promise(r => setTimeout(r, delay));
        continue;
      }

      throw err;
    }
  }
  throw lastErr;
}
