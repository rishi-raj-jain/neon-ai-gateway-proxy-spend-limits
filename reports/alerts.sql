SELECT a.created_at::timestamp(0) AS created_at, b.scope, a.subject, b.period, a.threshold,
       round(a.spent_usd, 6) AS spent_usd, a.limit_usd, a.webhook_status
FROM budget_alerts a
JOIN budgets b ON b.id = a.budget_id
WHERE a.created_at >= date_trunc('month', now(), 'UTC')
ORDER BY a.created_at;
