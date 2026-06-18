import Anthropic from '@anthropic-ai/sdk';
import 'dotenv/config';

async function test() {
  const client = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
  const modelsToTest = [
    "claude-3-sonnet-20240229",
    "claude-3-opus-20240229",
    "claude-3-haiku-20240307",
    "claude-2.1",
    "claude-2.0"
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
