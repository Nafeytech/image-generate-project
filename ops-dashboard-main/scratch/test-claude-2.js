import Anthropic from '@anthropic-ai/sdk';
import 'dotenv/config';

async function test() {
  const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
  try {
    const response = await client.messages.create({
      model: "claude-3-5-sonnet-20240620",
      max_tokens: 10,
      messages: [{ role: "user", content: "Hi" }]
    });
    console.log(`Success:`, response.content[0].text);
  } catch (err) {
    console.error(`Failed:`, err.message);
  }
}
test();
