import 'dotenv/config';
import OpenAI from 'openai';

let _client = null;

function getClient() {
  if (_client) return _client;
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) {
    throw new Error("OPENAI_API_KEY is not set in your .env file.");
  }
  _client = new OpenAI({ apiKey });
  return _client;
}

export async function generateText({ systemInstruction, prompt, model = "gpt-4o-mini", maxTokens = 4096, responseMimeType }) {
  const client = getClient();
  
  // Convert responseMimeType to OpenAI JSON mode
  const responseFormat = responseMimeType === "application/json" ? { type: "json_object" } : { type: "text" };
  
  const messages = [];
  if (systemInstruction) {
    messages.push({ role: "system", content: systemInstruction });
  }
  
  // If JSON is requested, ensure the word "json" is in the prompt as OpenAI requires it
  let finalPrompt = prompt;
  if (responseFormat.type === "json_object" && !finalPrompt.toLowerCase().includes("json") && (!systemInstruction || !systemInstruction.toLowerCase().includes("json"))) {
    finalPrompt += "\n\nPlease respond in JSON format.";
  }
  
  messages.push({ role: "user", content: finalPrompt });

  let lastErr = null;
  const maxAttempts = 3;

  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const response = await client.chat.completions.create({
        model: model,
        messages: messages,
        max_tokens: maxTokens,
        response_format: responseFormat,
      });

      const extractedText = response.choices[0]?.message?.content || "";

      if (!extractedText.trim()) {
        throw new Error(`OpenAI returned empty text`);
      }

      return {
        text: extractedText,
        usage: {
          input_tokens: response.usage?.prompt_tokens || 0,
          output_tokens: response.usage?.completion_tokens || 0
        }
      };
    } catch (err) {
      lastErr = err;
      const errMsg = err.message || "";
      const isRateLimit = errMsg.includes("429") || errMsg.includes("rate limit") || errMsg.includes("overloaded");
      const isTimeout = errMsg.includes("timeout") || errMsg.includes("fetch failed");

      if ((isRateLimit || isTimeout) && attempt < maxAttempts) {
        const delay = Math.min(2000 * Math.pow(2, attempt - 1), 8000);
        console.warn(`[openai-wrapper] Retryable error on attempt ${attempt}. Retrying in ${delay / 1000}s...`);
        await new Promise(r => setTimeout(r, delay));
        continue;
      }

      throw err;
    }
  }
  throw lastErr;
}
