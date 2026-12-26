import { createNeon } from '@neon/ai-sdk-provider';
import { APICallError, generateText } from 'ai';

const neon = createNeon({
  baseURL: process.env.PROXY_URL,
  apiKey: process.env.PROXY_KEY,
});

try {
  await generateText({ model: neon('claude-haiku-5-5'), prompt: 'Say hi' });
} catch (err) {
  if (APICallError.isInstance(err) && err.statusCode === 402) {
    console.log(err.message);
  } else throw err;
}
