import Anthropic from '@anthropic-ai/sdk';
import 'dotenv/config';

async function test() {
  const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
  try {
    const response = await client.messages.create({
      model: "claude-3-5-sonnet-20241022",
      max_tokens: 1000,
      messages: [{ role: "user", content: "Hello" }]
    });
    console.log("Success:", response.content[0].text);
  } catch (err) {
    console.error("Failed 20241022:", err.message);
  }
}
test();
