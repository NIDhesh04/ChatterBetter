-- ChatterBetter PostgreSQL 17 Initial Schema Rollback

DROP INDEX IF EXISTS idx_outbox_pending;
DROP INDEX IF EXISTS idx_scorecards_findings_gin;
DROP INDEX IF EXISTS idx_segments_tsv_gin;
DROP INDEX IF EXISTS idx_segments_call_seq;
DROP INDEX IF EXISTS idx_calls_tenant_status_score;
DROP INDEX IF EXISTS idx_calls_tenant_created;

DROP TABLE IF EXISTS dlq_jobs;
DROP TABLE IF EXISTS webhook_deliveries;
DROP TABLE IF EXISTS webhook_endpoints;
DROP TABLE IF EXISTS outbox_events;
DROP TABLE IF EXISTS qa_overrides;
DROP TABLE IF EXISTS qa_scorecards;
DROP TABLE IF EXISTS transcript_segments;
DROP TABLE IF EXISTS calls;
DROP TABLE IF EXISTS qa_rubrics;
DROP TABLE IF EXISTS api_keys;
DROP TABLE IF EXISTS tenants;
