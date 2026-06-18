import 'dotenv/config';
import { generateText } from "./src/lib/gemini-wrapper.js";
import { CONTENT_GENERATION_PROMPT } from "./src/modules/ai-lister/prompts/content-templates.js";

async function test() {
  try {
    console.log("Testing generateContent...");
    const response = await generateText({
      prompt: `Generate unique product content:\n\n${JSON.stringify({ title: "Test Lamp", colors: ["Black"] }, null, 2)}`,
      systemInstruction: CONTENT_GENERATION_PROMPT,
      model: "gemini-2.5-pro",
      maxTokens: 4000,
      responseMimeType: "application/json",
    });
    console.log("SUCCESS:");
    console.log("text:", response.text);
    console.log("usage:", response.usage);
  } catch (err) {
    console.error("ERROR:", err.message);
  }
}

test();
