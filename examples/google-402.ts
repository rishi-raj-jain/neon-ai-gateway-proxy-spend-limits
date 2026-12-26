import { ApiError, GoogleGenAI } from '@google/genai';

const ai = new GoogleGenAI({
  apiKey: process.env.PROXY_KEY,
  httpOptions: {
    baseUrl: `${process.env.PROXY_URL}/gemini`,
    apiVersion: 'v1beta',
  },
});

try {
  await ai.models.generateContent({
    model: 'gemini-3-8-flash',
    contents: 'Say hi',
  });
} catch (err) {
  if (err instanceof ApiError && err.status === 402) {
    console.log(JSON.parse(err.message).error.details[0].reason);
  } else throw err;
}
