import dns from "node:dns";
dns.setDefaultResultOrder("ipv4first");

import { setGlobalDispatcher, Agent } from "undici";
setGlobalDispatcher(new Agent({ connect: { timeout: 120000 } }));

import { GoogleGenAI } from "@google/genai";
import 'dotenv/config';

const apiKey = process.env.GEMINI_IMAGE_API_KEY || process.env.GEMINI_API_KEY;
if (!apiKey) {
  console.error("GEMINI_API_KEY is not defined!");
  process.exit(1);
}

const client = new GoogleGenAI({ apiKey });

async function test() {
  console.log(`[test] Starting gemini-3-pro-image-preview...`);
  const start = Date.now();
  try {
    const response = await client.models.generateContent({
      model: "gemini-3-pro-image-preview",
      contents: "A beautiful minimalist ceiling light, Kinfolk style",
      config: {
        responseModalities: ["TEXT", "IMAGE"],
        thinkingConfig: { thinkingBudget: 1024 }
      }
    });

    console.log(`[test] Success in ${((Date.now() - start)/1000).toFixed(1)}s!`);
    console.log("Response object structure keys:", Object.keys(response));
    const candidates = response.candidates || [];
    console.log("Candidates length:", candidates.length);
    if (candidates[0]) {
      const parts = candidates[0].content?.parts || [];
      console.log("Parts length:", parts.length);
      parts.forEach((p, idx) => {
        console.log(`Part ${idx} keys:`, Object.keys(p));
        if (p.inlineData) {
          console.log(`Part ${idx} inlineData mimeType:`, p.inlineData.mimeType);
          console.log(`Part ${idx} inlineData data length:`, p.inlineData.data?.length);
        }
      });
    }
  } catch (err) {
    console.error("Failed:", err);
  }
}
test();
