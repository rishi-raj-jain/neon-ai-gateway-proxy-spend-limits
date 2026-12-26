SELECT k.name AS key, l.user_id AS "user", l.team,
       count(*) FILTER (WHERE l.status = 'settled') AS requests,
       count(*) FILTER (WHERE l.status = 'blocked') AS blocked,
       round(sum(l.cost_usd), 6) AS spent_usd
FROM spend_ledger l
JOIN proxy_keys k ON k.id = l.key_id
WHERE l.created_at >= date_trunc('day', now(), 'UTC')
GROUP BY 1, 2, 3
ORDER BY spent_usd DESC;
