-- Aggregate evidence only. Set since to the start of an isolated test run.
\set ON_ERROR_STOP on
WITH sample AS (
  SELECT o.id, o.status, o.ready_at, count(f.id) AS offers,
    count(f.id) FILTER (WHERE f.accepted_at IS NOT NULL) AS acceptances,
    extract(epoch FROM min(f.offered_at)-o.ready_at)*1000 AS offer_ms,
    extract(epoch FROM min(f.accepted_at)-o.ready_at)*1000 AS assigned_ms
  FROM orders o LEFT JOIN offers f ON f.order_id=o.id
  WHERE o.created_at >= :'since'::timestamptz GROUP BY o.id
)
SELECT count(*) AS orders, count(*) FILTER (WHERE status='DELIVERED') AS delivered,
  count(*) FILTER (WHERE offers=0) AS unoffered,
  count(*) FILTER (WHERE offers>1) AS reoffers,
  count(*) FILTER (WHERE acceptances>1) AS double_assignment,
  round((percentile_cont(0.95) WITHIN GROUP (ORDER BY offer_ms))::numeric) AS p95_offer_ms,
  round((percentile_cont(0.95) WITHIN GROUP (ORDER BY assigned_ms))::numeric) AS p95_assigned_ms
FROM sample;
SELECT count(*) FILTER (WHERE active+reserved>capacity) AS over_capacity,
       sum(active+reserved) AS occupied_now FROM riders;
SELECT count(*) AS unfinished_jobs FROM dispatch_jobs WHERE finished_at IS NULL;
