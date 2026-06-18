import fs from "fs/promises";
import path from "path";
import { isolateReference } from "../src/modules/ai-lister/reference-isolator.js";

async function main() {
  const testImagePath = "data/ai-lister-runs/ai-lister-2026-06-13T16-41-07/reference-default.jpg";
  console.log("Loading image...", testImagePath);
  const buf = await fs.readFile(testImagePath);
  console.log("Running isolateReference...");
  const t0 = Date.now();
  const result = await isolateReference(buf, { studioOnly: false, cacheKey: testImagePath });
  console.log(`Done in ${Date.now() - t0}ms. Buffer size:`, result.length);
  if (result.transparentBuf) {
    console.log("Got transparent buf of size:", result.transparentBuf.length);
  }
}

main().catch(console.error);
