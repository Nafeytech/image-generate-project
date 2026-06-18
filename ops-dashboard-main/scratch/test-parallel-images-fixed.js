import dns from "dns";
dns.setDefaultResultOrder("ipv4first");

import { setGlobalDispatcher, Agent } from 'undici';
setGlobalDispatcher(new Agent({ connect: { timeout: 120000 } }));

import OpenAI from 'openai';
import 'dotenv/config';

const openai = new OpenAI();

async function testModel(model) {
  console.log(`[test] Starting ${model}...`);
  const start = Date.now();
  try {
    const response = await openai.images.generate({
      model: model,
      prompt: "A beautiful wabi-sabi minimalist semi-flush ceiling light, kinfolk style",
      n: 1,
      size: "1024x1024",
      quality: "high"
    });
    console.log(`[test] Success ${model} in ${((Date.now() - start)/1000).toFixed(1)}s:`, response.data[0].url);
  } catch (err) {
    console.error(`[test] Failed ${model} in ${((Date.now() - start)/1000).toFixed(1)}s:`, err.message);
  }
}

async function run() {
  await testModel("gpt-image-2");
}
run();
