import { GoogleGenAI } from "@google/genai";
import 'dotenv/config';

async function test() {
  const client = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
  try {
    const response = await client.models.generateContent({
      model: "gemini-2.5-flash",
      contents: "Hello",
    });
    console.log("Success:", response.text);
  } catch (err) {
    console.error("Error:", err.message);
    if (err.cause) console.error("Cause:", err.cause);
  }
}
test();
