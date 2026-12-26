# Set spend limits per key, user, and team for Neon AI Gateway

![](https://neon.com/api/og?title=U2V0IHNwZW5kIGxpbWl0cyBwZXIga2V5LCB1c2VyLCBhbmQgdGVhbSBmb3IgTmVvbiBBSSBHYXRld2F5)

<p>
  An API-compatible proxy for Neon AI Gateway on Neon Functions, with a spend limits module that gives each proxy key, user, team, and deployment a daily, weekly, monthly, or lifetime budget. It holds the most each request can cost in Neon Postgres before forwarding it, returns <code>402</code> when a budget has no room, and records spend and threshold alerts.
</p>

Guide &rarr; https://neon.com/guides/ai-gateway-proxy-spend-limits

## Get started

You need Node.js 24 and the Neon CLI (`npm i -g neon@latest`), plus a Neon account with AI Gateway prepaid credits.

```bash
git clone https://github.com/rishi-raj-jain/neon-ai-gateway-proxy-spend-limits
cd neon-ai-gateway-proxy-spend-limits
npm install
cp .env.example .env.local
```

Link the directory to a Neon project and branch, which writes the branch's variables to `.env.local`:

```bash
neon link
```

Set `BUDGET_WEBHOOK_SECRET` in `.env.local` to a random value, for example the output of `openssl rand -hex 32`. Then create the tables, copy the model prices from the catalog, and deploy:

```bash
neon psql -- -f schema.sql
neon psql -- -f budgets.sql
node --env-file=.env.local scripts/sync-prices.ts
neon deploy --env .env.local
```

Create a proxy key, which the script prints once:

```bash
node --env-file=.env.local scripts/keys.ts create --name alice-laptop --user alice --team web
```

The [guide](https://neon.com/guides/ai-gateway-proxy-spend-limits) covers setting budgets for each scope and period, the `402` error and `x-budget-*` headers, alerts with a signed webhook, and the spend reports in `reports/`.

## What's in it

- `src/policies/spend-limits.ts` is the spend limits module: holds before a request, settlement after it, alerts, and `GET /_proxy/spend-limits`.
- `budgets.sql` creates the `budgets`, `spend_ledger`, and `budget_alerts` tables and the SQL functions the module calls.
- `src/` also holds the base proxy, which the [proxy guide](https://neon.com/guides/ai-gateway-proxy-neon-functions) explains, and `schema.sql` creates its `proxy_keys` and `model_prices` tables.
- `examples/` has a webhook receiver for alerts and the SDK snippets from the guide.
- `reports/` has the spend and alert queries.

## License

MIT
