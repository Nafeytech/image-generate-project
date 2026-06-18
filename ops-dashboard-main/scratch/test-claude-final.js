import Anthropic from '@anthropic-ai/sdk';
import 'dotenv/config';

async function test() {
  const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
  try {
    const response = await client.messages.create({
      model: "claude-sonnet-4-6",
      max_tokens: 10,
      messages: [{ role: "user", content: "Hi" }]
    });
    console.log(`Success:`, response.content[0].text);
  } catch (err) {
    console.error(`Failed:`, err.message);
  }
}
test();
