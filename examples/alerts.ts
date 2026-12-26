import { createHmac, timingSafeEqual } from 'node:crypto';
import { Hono } from 'hono';

const app = new Hono();

app.post('/', async (c) => {
  const body = await c.req.text();
  const expected = `sha256=${createHmac('sha256', process.env.BUDGET_WEBHOOK_SECRET!).update(body).digest('hex')}`;
  const signature = c.req.header('x-budget-signature') ?? '';
  if (
    signature.length !== expected.length ||
    !timingSafeEqual(Buffer.from(signature), Buffer.from(expected))
  ) {
    return c.json({ error: 'invalid signature' }, 401);
  }
  const alert = JSON.parse(body);
  console.log(
    `${alert.budget.scope} ${alert.budget.subject}: ${alert.threshold}% of $${alert.limit_usd} used`
  );
  return c.json({ ok: true });
});

export default app;
