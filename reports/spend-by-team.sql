SELECT team, count(DISTINCT user_id) AS users, count(*) AS requests,
       round(sum(cost_usd), 6) AS spent_usd
FROM spend_ledger
WHERE status = 'settled' AND created_at >= date_trunc('month', now(), 'UTC')
GROUP BY team
ORDER BY spent_usd DESC;
