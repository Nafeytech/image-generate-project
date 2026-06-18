import 'dotenv/config';
import { generateLampDescription } from "../src/modules/ai-lister/content-generator.js";

async function run() {
  const dummyProductData = {
    title: "Japanese Wabi-sabi Iron Glass 1-Light Semi-Flush Mount Light",
    description: "This is a beautiful Japanese wabi-sabi iron glass semi-flush mount light. It features a unique iron glass texture and a warm light.",
    lamp_type: "ceiling_light",
    materials: ["iron", "glass"],
    colors: [
      { name: "Black", hex: "#000000" },
      { name: "White", hex: "#ffffff" }
    ],
    style_keywords: ["wabi-sabi", "japanese", "minimalist"]
  };

  try {
    console.log("Calling generateLampDescription...");
    const desc = await generateLampDescription(dummyProductData);
    console.log("SUCCESS! Description is:", desc);
  } catch (err) {
    console.error("ERROR CAUGHT in test script:", err.message);
    if (err.cause) {
      console.error("Cause:", err.cause);
    }
  }
}

run();
