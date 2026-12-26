import OpenAI from 'openai';

const client = new OpenAI({
  baseURL: `${process.env.PROXY_URL}/v1`,
  apiKey: process.env.PROXY_KEY,
});

try {
  await client.chat.completions.create({
    model: 'gpt-5-4-mini',
    messages: [{ role: 'user', content: 'Say hi' }],
  });
} catch (err) {
  if (err instanceof OpenAI.APIError && err.status === 402) {
    console.log(err.code, err.headers?.get('x-budget-reset'));
  } else throw err;
}
