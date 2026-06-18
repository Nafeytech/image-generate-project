import dns from "node:dns";
dns.setDefaultResultOrder("ipv4first");

import { setGlobalDispatcher, Agent } from "undici";
setGlobalDispatcher(new Agent({ connect: { timeout: 120000 } }));

import { GoogleGenAI } from "@google/genai";
import fs from "fs/promises";
import path from "path";
import 'dotenv/config';

const apiKey = process.env.GEMINI_IMAGE_API_KEY || process.env.GEMINI_API_KEY;
const client = new GoogleGenAI({ apiKey });

async function testEdit(prompt, outputFile) {
  try {
    const imgBuf = await fs.readFile(path.join(process.cwd(), "scratch/test-light.jpg"));
    const base64 = imgBuf.toString("base64");

    console.log(`[test] Prompt: ${prompt}`);
    const contents = [
      { inlineData: { mimeType: "image/jpeg", data: base64 } },
      { text: prompt },
    ];

    const response = await client.models.generateContent({
      model: "gemini-3-pro-image-preview",
      contents,
      config: {
        responseModalities: ["IMAGE"],
      }
    });

    const candidates = response.candidates || [];
    if (candidates[0] && candidates[0].content?.parts) {
      for (const part of candidates[0].content.parts) {
        if (part.inlineData?.data) {
          await fs.writeFile(
            path.join(process.cwd(), "scratch", outputFile), 
            Buffer.from(part.inlineData.data, "base64")
          );
          console.log(`[test] Saved to ${outputFile}`);
          return;
        }
      }
    }
    console.log(`[test] No image returned for ${outputFile}`);
  } catch (err) {
    console.error(`[test] Error for ${outputFile}:`, err.message);
  }
}

async function runTests() {
  await testEdit(
    "Edit this image. Change the background to solid #D7D7D7 studio gray. Do not change the object itself at all. The object must remain 100% identical. Turn on the light so it glows warm.",
    "test-edit-1.jpg"
  );
  
  await testEdit(
    "Extract the exact object from this reference image and place it on a seamless #D7D7D7 background. Subject preservation is critical: copy the object 1-to-1 without altering its shape, proportions, materials, or colors. Make the light emit a warm glow.",
    "test-edit-2.jpg"
  );
}

runTests();
