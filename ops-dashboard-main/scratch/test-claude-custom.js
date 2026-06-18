import Anthropic from '@anthropic-ai/sdk';
import 'dotenv/config';

async function test() {
  const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
  const modelsToTest = [
    "sonnet-4.6",
    "claude-sonnet-4.6",
    "claude-4.6-sonnet",
    "claude-3-5-sonnet",
    "sonnet-3.5"
  ];
  
  for (const model of modelsToTest) {
    try {
      const response = await client.messages.create({
        model: model,
        max_tokens: 10,
        messages: [{ role: "user", content: "Hi" }]
      });
      console.log(`Success ${model}:`, response.content[0].text);
      return;
    } catch (err) {
      console.error(`Failed ${model}:`, err.message);
    }
  }
}
test();
