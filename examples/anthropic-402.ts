import Anthropic from '@anthropic-ai/sdk';

const client = new Anthropic({
  baseURL: `${process.env.PROXY_URL}/anthropic`,
  apiKey: process.env.PROXY_KEY,
});

try {
  await client.messages.create({
    model: 'claude-haiku-5-5',
    max_tokens: 1024,
    messages: [{ role: 'user', content: 'Say hi' }],
  });
} catch (err) {
  if (err instanceof Anthropic.PaymentRequiredError) {
    console.log(err.message);
  } else throw err;
}
