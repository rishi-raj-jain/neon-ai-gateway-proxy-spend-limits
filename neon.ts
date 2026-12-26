import { defineConfig } from '@neon/config/v1';

export default defineConfig({
  aiGateway: true,
  functions: {
    proxy: {
      name: 'AI Gateway proxy',
      source: './src/index.ts',
      env: {
        BUDGET_WEBHOOK_SECRET: {
          value: process.env.BUDGET_WEBHOOK_SECRET,
          required: false,
        },
      },
    },
  },
});
