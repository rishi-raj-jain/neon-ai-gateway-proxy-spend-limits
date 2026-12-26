SELECT date_trunc('day', created_at, 'UTC')::date AS day, model,
       count(*) AS requests,
       sum(input_tokens + cache_read_tokens + cache_write_tokens) AS input_tokens,
       sum(output_tokens) AS output_tokens,
       round(sum(cost_usd), 6) AS spent_usd,
       round(sum(cost_usd) / nullif(sum(hold_usd), 0), 3) AS spent_per_held
FROM spend_ledger
WHERE status = 'settled'
GROUP BY 1, 2
ORDER BY 1 DESC, spent_usd DESC;
