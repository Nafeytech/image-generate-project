import OpenAI from 'openai';
import { toFile } from 'openai';
import 'dotenv/config';

async function test() {
  const openai = new OpenAI();
  try {
    // 1024x1024 transparent PNG
    const imgBuffer = Buffer.from("iVBORw0KGgoAAAANSUhEUgAABAAAAAQAAQMAAABx9w+nAAAABlBMVEUAAAD///+l2Z/dAAAAMUlEQVR42u3BAQ0AAADCIPunNsc3YAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAJwZpAAAE5sHkwAAAABJRU5ErkJggg==", "base64");
    const file = await toFile(imgBuffer, "reference.png", { type: "image/png" });
    console.log("Sending request to gpt-image-2...");
    const resp2 = await openai.images.edit({
      model: "gpt-image-2",
      image: file,
      prompt: "A beautiful lamp",
      n: 1,
      size: "1024x1024"
    });
    console.log("Success gpt-image-2:", resp2);
  } catch(e) {
    console.error("Failed gpt-image-2:", e.message);
  }
}
test();
