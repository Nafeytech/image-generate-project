import dns from "node:dns";
dns.setDefaultResultOrder("ipv4first");

import { setGlobalDispatcher, Agent } from "undici";
setGlobalDispatcher(new Agent({ connect: { timeout: 120000 } }));

import OpenAI from 'openai';
import 'dotenv/config';

const openai = new OpenAI();

async function test() {
  console.log(`[test] Starting gpt-image-2...`);
  try {
    const response = await openai.images.generate({
      model: "gpt-image-2",
      prompt: "A beautiful wabi-sabi minimalist semi-flush ceiling light, kinfolk style",
      n: 1,
      size: "1024x1024",
      quality: "high"
    });
    console.log("Success! Full response object keys:", Object.keys(response));
    console.log("Response data array length:", response.data?.length);
    if (response.data && response.data.length > 0) {
      console.log("First item keys:", Object.keys(response.data[0]));
      console.log("First item url length or exists:", !!response.data[0].url);
      console.log("First item b64_json length or exists:", !!response.data[0].b64_json);
      if (response.data[0].b64_json) {
        console.log("First item b64_json starts with:", response.data[0].b64_json.substring(0, 50));
      }
      if (response.data[0].url) {
        console.log("First item url starts with:", response.data[0].url.substring(0, 100));
      }
    }
  } catch (err) {
    console.error("Failed:", err);
  }
}
test();
