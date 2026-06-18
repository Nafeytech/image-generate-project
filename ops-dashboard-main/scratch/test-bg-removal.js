import { removeBackground } from "@imgly/background-removal-node";
import fs from "fs/promises";
import path from "path";

async function main() {
  console.log("Loading sample image...");
  const samplePath = "data/ai-lister-runs/ai-lister-2026-05-21T07-22-05/reference-white.jpg";
  try {
    const buffer = await fs.readFile(samplePath);
    const blob = new Blob([buffer], { type: "image/png" });
    console.log("Calling removeBackground...");
    const fgBlob = await removeBackground(blob);
    console.log("Background removed successfully!");
    const fgBuf = Buffer.from(await fgBlob.arrayBuffer());
    await fs.writeFile("scratch/isolated-test.png", fgBuf);
    console.log("Saved output to scratch/isolated-test.png");
  } catch (err) {
    console.error("Error running background removal:", err);
  }
}

main();
