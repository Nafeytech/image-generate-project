import sharp from "sharp";
import { removeBackground } from "@imgly/background-removal-node";
import fs from "fs/promises";

async function main() {
  console.log("Loading sharp and imgly...");
  const samplePath = "data/ai-lister-runs/ai-lister-2026-05-21T07-22-05/reference-white.jpg";
  try {
    const buffer = await fs.readFile(samplePath);
    console.log("Using sharp to get metadata...");
    const meta = await sharp(buffer).metadata();
    console.log("Sharp OK:", meta.width, "x", meta.height);
    
    const blob = new Blob([buffer], { type: "image/png" });
    console.log("Calling removeBackground...");
    const fgBlob = await removeBackground(blob);
    console.log("Background removed successfully!");
    
    const fgBuf = Buffer.from(await fgBlob.arrayBuffer());
    const outMeta = await sharp(fgBuf).metadata();
    console.log("Sharp on output OK:", outMeta.width, "x", outMeta.height);
  } catch (err) {
    console.error("Error:", err);
  }
}

main();
