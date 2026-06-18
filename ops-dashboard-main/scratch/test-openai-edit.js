import OpenAI from 'openai';
import 'dotenv/config';

async function test() {
  const openai = new OpenAI();
  try {
    const resp = await openai.images.edit({
      // omitting model, or trying dall-e-2
      model: "dall-e-2",
      image: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64"),
      prompt: "A beautiful lamp",
      n: 1,
      size: "1024x1024"
    });
    console.log("Success dall-e-2:", resp);
  } catch(e) {
    console.error("Failed dall-e-2:", e.message);
  }

  try {
    const resp2 = await openai.images.edit({
      model: "gpt-image-2",
      image: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==", "base64"),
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
