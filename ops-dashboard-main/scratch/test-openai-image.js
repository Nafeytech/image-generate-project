import dns from 'node:dns';
dns.setDefaultResultOrder('ipv4first');

import OpenAI from 'openai';
import 'dotenv/config';

async function test() {
  const openai = new OpenAI({ timeout: 60000 });
  const models = ["gpt-image-2", "dall-e-3", "dall-e-2"];
  
  for (const model of models) {
    console.log(`Testing image generate with model: ${model}...`);
    try {
      const response = await openai.images.generate({
        model: model,
        prompt: "A beautiful wabi-sabi minimalist semi-flush ceiling light, kinfolk style",
        n: 1,
        size: "1024x1024",
        quality: "high"
      });
      console.log(`Success ${model}:`, response.data[0].url || "Data returned but no URL");
      return;
    } catch (err) {
      console.error(`Failed ${model}:`, err.message);
    }
  }
}
test();
