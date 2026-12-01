-- ChatterBetter PostgreSQL 17 Query Plan & Index Verification
-- Seeds 5 tenants, 10,000 calls, 30,000 Hinglish/English segments,
-- 10,000 QA scorecards, and 10,000 outbox events, runs EXPLAIN (ANALYZE, BUFFERS)
-- on all 4 core index paths, and cleans up benchmark data afterward.

\pset pager off

BEGIN;

-- 1. Create 5 isolated benchmark tenants (2,000 calls each = 10,000 calls)
INSERT INTO tenants (id, name, plan_tier, rate_limit_rpm)
SELECT
    ('99999999-aaaa-bbbb-cccc-00000000000' || g)::uuid,
    'Bench Tenant ' || g,
    'enterprise',
    100000
FROM generate_series(1, 5) AS g;

INSERT INTO qa_rubrics (id, tenant_id, name, version, criteria_json, is_active)
SELECT
    ('88888888-aaaa-bbbb-cccc-00000000000' || g)::uuid,
    ('99999999-aaaa-bbbb-cccc-00000000000' || g)::uuid,
    'Bench Rubric',
    1,
    '[{"criterion_id":"c1","label":"SLA","description":"State SLA","weight":100,"mandatory_compliance":true}]'::jsonb,
    true
FROM generate_series(1, 5) AS g;

-- 2. Insert 10,000 calls across the 5 tenants
INSERT INTO calls (id, tenant_id, external_ref, agent_name, language, status, duration_ms, talk_ratio, overall_score, created_at, completed_at)
SELECT
    ('77777777-0000-4000-8000-' || lpad(to_hex(i), 12, '0'))::uuid,
    ('99999999-aaaa-bbbb-cccc-00000000000' || ((i % 5) + 1))::uuid,
    'BENCH-' || i,
    'Agent ' || (i % 50),
    CASE WHEN i % 2 = 0 THEN 'hi-en' ELSE 'en' END,
    'completed',
    90000,
    0.45,
    55 + (i % 45),
    now() - ((10000 - i) * interval '10 seconds'),
    now() - ((10000 - i) * interval '10 seconds') + interval '5 seconds'
FROM generate_series(1, 10000) AS i;

-- 3. Insert 30,000 transcript segments (~2% match 'bhaiya refund' to mirror selective Hinglish search)
INSERT INTO transcript_segments (call_id, tenant_id, seq_id, speaker, start_ms, end_ms, text, confidence)
SELECT
    ('77777777-0000-4000-8000-' || lpad(to_hex(((j - 1) / 3) + 1), 12, '0'))::uuid,
    ('99999999-aaaa-bbbb-cccc-00000000000' || (((((j - 1) / 3) + 1) % 5) + 1))::uuid,
    ((j - 1) % 3) + 1,
    CASE WHEN j % 2 = 0 THEN 'customer' ELSE 'agent' END,
    ((j - 1) % 3) * 5000,
    (((j - 1) % 3) + 1) * 5000,
    CASE
        WHEN j % 50 = 0 THEN 'Bhaiya mera order abhi tak nahi aaya, turant full refund chahiye.'
        WHEN j % 3 = 0 THEN 'Thank you for verifying your account details with support today.'
        ELSE 'I have checked the shipment tracking and shared the invoice update.'
    END,
    0.94
FROM generate_series(1, 30000) AS j;

-- 4. Insert 10,000 scorecards (0.5% carry compliance_miss flag)
INSERT INTO qa_scorecards (call_id, tenant_id, rubric_id, idempotency_key, overall_score, sentiment, summary, findings_json, model_name, processing_ms)
SELECT
    ('77777777-0000-4000-8000-' || lpad(to_hex(i), 12, '0'))::uuid,
    ('99999999-aaaa-bbbb-cccc-00000000000' || ((i % 5) + 1))::uuid,
    ('88888888-aaaa-bbbb-cccc-00000000000' || ((i % 5) + 1))::uuid,
    'bench-' || i || ':v1',
    55 + (i % 45),
    CASE WHEN i % 200 = 0 THEN 'mixed' ELSE 'positive' END,
    'Benchmark QA evaluation summary',
    CASE
        WHEN i % 200 = 0 THEN '{"flags":[{"type":"compliance_miss","label":"Missing SLA"}]}'::jsonb
        ELSE '{"flags":[]}'::jsonb
    END,
    'mock-rule-based-v1',
    120
FROM generate_series(1, 10000) AS i;

-- 5. Insert 10,000 outbox events (9,950 published + 50 pending)
-- Kept inside this uncommitted transaction so live gateway outbox relay cannot claim them.
INSERT INTO outbox_events (aggregate_id, event_type, payload, status, created_at, published_at)
SELECT
    '99999999-aaaa-bbbb-cccc-000000000001'::uuid,
    'call.completed',
    jsonb_build_object('bench', true, 'seq', i),
    CASE WHEN i <= 9950 THEN 'published' ELSE 'pending' END,
    now() - ((10000 - i) * interval '1 second'),
    CASE WHEN i <= 9950 THEN now() ELSE NULL END
FROM generate_series(1, 10000) AS i;

ANALYZE calls;
ANALYZE transcript_segments;
ANALYZE qa_scorecards;
ANALYZE outbox_events;

\echo '=== QUERY 1: Keyset Cursor Pagination (idx_calls_tenant_created) ==='
EXPLAIN (ANALYZE, BUFFERS)
SELECT id, agent_name, status, overall_score, created_at
FROM calls
WHERE tenant_id = '99999999-aaaa-bbbb-cccc-000000000001'::uuid
  AND (created_at, id) < (now(), 'ffffffff-ffff-ffff-ffff-ffffffffffff'::uuid)
ORDER BY created_at DESC, id DESC
LIMIT 20;

\echo '=== QUERY 2: Hinglish Simple Full-Text Search (idx_segments_tsv_gin) ==='
EXPLAIN (ANALYZE, BUFFERS)
SELECT c.id, c.agent_name, c.created_at
FROM calls c
WHERE c.tenant_id = '99999999-aaaa-bbbb-cccc-000000000001'::uuid
  AND EXISTS (
      SELECT 1
      FROM transcript_segments ts
      WHERE ts.call_id = c.id
        AND ts.tenant_id = c.tenant_id
        AND ts.tsv @@ websearch_to_tsquery('simple', 'bhaiya refund')
  )
ORDER BY c.created_at DESC, c.id DESC
LIMIT 20;

\echo '=== QUERY 3: JSONB Compliance Flag Filter (idx_scorecards_findings_gin) ==='
EXPLAIN (ANALYZE, BUFFERS)
SELECT qs.call_id, qs.overall_score, qs.created_at
FROM qa_scorecards qs
WHERE qs.tenant_id = '99999999-aaaa-bbbb-cccc-000000000001'::uuid
  AND qs.findings_json @> '{"flags":[{"type":"compliance_miss"}]}'::jsonb
ORDER BY qs.created_at DESC
LIMIT 20;

\echo '=== QUERY 4: Partial Pending Outbox Claim (idx_outbox_pending) ==='
EXPLAIN (ANALYZE, BUFFERS)
SELECT id, aggregate_id, event_type, payload
FROM outbox_events
WHERE status = 'pending'
ORDER BY created_at ASC
LIMIT 25
FOR UPDATE SKIP LOCKED;

ROLLBACK;

ANALYZE calls;
ANALYZE transcript_segments;
ANALYZE qa_scorecards;
ANALYZE outbox_events;
