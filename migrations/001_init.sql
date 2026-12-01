-- ChatterBetter PostgreSQL 17 Initial Schema (Stage-2 Contract)
-- Compatible with golang-migrate and sqlc.
-- Naming aligns with ARCHITECTURE.md (ChatterBetter).

-- 1. tenants
CREATE TABLE tenants (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    name TEXT NOT NULL,
    plan_tier TEXT NOT NULL DEFAULT 'starter'
        CHECK (plan_tier IN ('demo', 'starter', 'growth', 'enterprise')),
    rate_limit_rpm INTEGER NOT NULL DEFAULT 120
        CHECK (rate_limit_rpm > 0),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 2. api_keys
CREATE TABLE api_keys (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    name TEXT NOT NULL DEFAULT 'Default Key',
    key_prefix TEXT NOT NULL,
    key_hash TEXT NOT NULL UNIQUE,
    revoked_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 3. qa_rubrics
CREATE TABLE qa_rubrics (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    version INTEGER NOT NULL DEFAULT 1
        CHECK (version > 0),
    criteria_json JSONB NOT NULL,
    is_active BOOLEAN NOT NULL DEFAULT true,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (tenant_id, name, version)
);

-- 4. calls
CREATE TABLE calls (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    external_ref TEXT,
    agent_name TEXT NOT NULL DEFAULT 'Unknown Agent',
    language TEXT NOT NULL DEFAULT 'en-IN'
        CHECK (language IN ('en', 'en-IN', 'hi-en', 'hi')),
    status TEXT NOT NULL DEFAULT 'ingesting'
        CHECK (status IN ('ingesting', 'queued', 'processing', 'completed', 'failed')),
    audio_object_key TEXT,
    duration_ms INTEGER
        CHECK (duration_ms IS NULL OR duration_ms >= 0),
    talk_ratio DOUBLE PRECISION
        CHECK (talk_ratio IS NULL OR (talk_ratio >= 0.0 AND talk_ratio <= 1.0)),
    overall_score DOUBLE PRECISION
        CHECK (overall_score IS NULL OR (overall_score >= 0.0 AND overall_score <= 100.0)),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    completed_at TIMESTAMPTZ
);

-- 5. transcript_segments
CREATE TABLE transcript_segments (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    call_id UUID NOT NULL REFERENCES calls(id) ON DELETE CASCADE,
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    seq_id INTEGER NOT NULL
        CHECK (seq_id >= 0),
    speaker TEXT NOT NULL
        CHECK (speaker IN ('agent', 'customer', 'system', 'unknown')),
    start_ms INTEGER NOT NULL
        CHECK (start_ms >= 0),
    end_ms INTEGER NOT NULL
        CHECK (end_ms >= start_ms),
    text TEXT NOT NULL,
    confidence DOUBLE PRECISION
        CHECK (confidence IS NULL OR (confidence >= 0.0 AND confidence <= 1.0)),
    tsv TSVECTOR GENERATED ALWAYS AS (to_tsvector('simple', coalesce(text, ''))) STORED,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 6. qa_scorecards
CREATE TABLE qa_scorecards (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    call_id UUID NOT NULL UNIQUE REFERENCES calls(id) ON DELETE CASCADE,
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    rubric_id UUID NOT NULL REFERENCES qa_rubrics(id) ON DELETE RESTRICT,
    idempotency_key TEXT NOT NULL UNIQUE,
    overall_score DOUBLE PRECISION NOT NULL
        CHECK (overall_score >= 0.0 AND overall_score <= 100.0),
    sentiment TEXT NOT NULL
        CHECK (sentiment IN ('positive', 'neutral', 'mixed', 'negative')),
    summary TEXT NOT NULL,
    findings_json JSONB NOT NULL,
    model_name TEXT NOT NULL,
    processing_ms INTEGER NOT NULL
        CHECK (processing_ms >= 0),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 7. qa_overrides
CREATE TABLE qa_overrides (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    scorecard_id UUID NOT NULL REFERENCES qa_scorecards(id) ON DELETE CASCADE,
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    reviewer_name TEXT NOT NULL,
    criterion_id TEXT NOT NULL,
    ai_score DOUBLE PRECISION NOT NULL
        CHECK (ai_score >= 0.0),
    human_score DOUBLE PRECISION NOT NULL
        CHECK (human_score >= 0.0),
    note TEXT NOT NULL DEFAULT '',
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 8. outbox_events
CREATE TABLE outbox_events (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    aggregate_id UUID NOT NULL,
    event_type TEXT NOT NULL
        CHECK (event_type IN ('call.completed', 'webhook.outbound')),
    payload JSONB NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'published', 'failed')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    published_at TIMESTAMPTZ
);

-- 9. webhook_endpoints
CREATE TABLE webhook_endpoints (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    url TEXT NOT NULL
        CHECK (url ~ '^https?://'),
    signing_secret TEXT NOT NULL,
    is_active BOOLEAN NOT NULL DEFAULT true,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 10. webhook_deliveries
CREATE TABLE webhook_deliveries (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    endpoint_id UUID NOT NULL REFERENCES webhook_endpoints(id) ON DELETE CASCADE,
    call_id UUID REFERENCES calls(id) ON DELETE SET NULL,
    event_type TEXT NOT NULL,
    payload JSONB NOT NULL,
    http_status INTEGER
        CHECK (http_status IS NULL OR (http_status >= 100 AND http_status <= 599)),
    latency_ms INTEGER
        CHECK (latency_ms IS NULL OR latency_ms >= 0),
    attempt INTEGER NOT NULL DEFAULT 1
        CHECK (attempt > 0),
    status TEXT NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'delivered', 'failed', 'timeout')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- 11. dlq_jobs
CREATE TABLE dlq_jobs (
    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id UUID NOT NULL REFERENCES tenants(id) ON DELETE CASCADE,
    call_id UUID REFERENCES calls(id) ON DELETE SET NULL,
    stream_message_id TEXT NOT NULL,
    payload JSONB NOT NULL,
    error_message TEXT NOT NULL,
    attempts INTEGER NOT NULL DEFAULT 1
        CHECK (attempts > 0),
    resolved_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Indexes (per ARCHITECTURE.md Section 4.4)
CREATE INDEX idx_calls_tenant_created
    ON calls (tenant_id, created_at DESC, id DESC);

CREATE INDEX idx_calls_tenant_status_score
    ON calls (tenant_id, status, overall_score);

CREATE UNIQUE INDEX idx_segments_call_seq
    ON transcript_segments (call_id, seq_id);

CREATE INDEX idx_segments_tsv_gin
    ON transcript_segments USING GIN (tsv);

CREATE INDEX idx_scorecards_findings_gin
    ON qa_scorecards USING GIN (findings_json jsonb_path_ops);

CREATE INDEX idx_outbox_pending
    ON outbox_events (created_at)
    WHERE status = 'pending';
