// Worker script for running imgly background removal in a clean subprocess.
// This prevents DLL collisions between sharp and onnxruntime-node on Windows.
// DO NOT import sharp or any other native modules in this file.

import { removeBackground } from "@imgly/background-removal-node";
import fs from "fs/promises";

async function main() {
  const [,, inputPath, outputPath] = process.argv;
  if (!inputPath || !outputPath) {
    console.error("Usage: node bg-remover-worker.js <inputPath> <outputPath>");
    process.exit(1);
  }

  try {
    const buffer = await fs.readFile(inputPath);
    const blob = new Blob([buffer], { type: "image/png" });
    const fgBlob = await removeBackground(blob);
    const fgBuf = Buffer.from(await fgBlob.arrayBuffer());
    await fs.writeFile(outputPath, fgBuf);
    process.exit(0);
  } catch (err) {
    console.error("Worker error:", err.message);
    process.exit(1);
  }
}

main();
