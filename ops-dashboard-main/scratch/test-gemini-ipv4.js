import { GoogleGenAI } from "@google/genai";
import 'dotenv/config';
import dns from "dns";

// Force IPv4 first to avoid 10s IPv6 timeout
dns.setDefaultResultOrder("ipv4first");

async function test() {
  const client = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
  const start = Date.now();
  try {
    const response = await client.models.generateContent({
      model: "gemini-2.5-flash",
      contents: "Hello IPv4",
    });
    console.log(`Success in ${Date.now() - start}ms:`, response.text);
  } catch (err) {
    console.error(`Error in ${Date.now() - start}ms:`, err.message);
  }
}
test();
