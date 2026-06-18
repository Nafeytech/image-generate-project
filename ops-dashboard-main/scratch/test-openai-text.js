import OpenAI from 'openai';
import 'dotenv/config';

async function test() {
  const openai = new OpenAI();
  try {
    const response = await openai.chat.completions.create({
      model: "gpt-4o-mini",
      messages: [{ role: "user", content: "Hello" }],
      max_tokens: 10
    });
    console.log("Success gpt-4o-mini:", response.choices[0].message.content);
  } catch (err) {
    console.error("Failed gpt-4o-mini:", err.message);
  }
}
test();
