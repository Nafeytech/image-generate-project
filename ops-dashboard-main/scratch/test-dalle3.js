import 'dotenv/config';
import OpenAI from 'openai';
import fs from 'fs/promises';

async function test() {
  const openai = new OpenAI();
  try {
    // try calling edit with dall-e-3
    const resp = await openai.images.edit({
      model: "dall-e-3",
      image: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64"),
      prompt: "A beautiful lamp",
      n: 1,
      size: "1024x1024"
    });
    console.log("Success!", resp);
  } catch(e) {
    console.error("Failed dall-e-3 edit:", e.message);
  }
}
test();
