-- name: UpsertDemoTenant :one
INSERT INTO tenants (
    id,
    name,
    plan_tier,
    rate_limit_rpm
) VALUES (
    $1,
    $2,
    'demo',
    $3
)
ON CONFLICT (id) DO NOTHING
RETURNING *;

-- name: UpsertDemoAPIKey :exec
INSERT INTO api_keys (
    id,
    tenant_id,
    name,
    key_prefix,
    key_hash
) VALUES (
    $1,
    $2,
    $3,
    $4,
    $5
)
ON CONFLICT (key_hash) DO NOTHING;

-- name: UpsertDemoRubric :exec
INSERT INTO qa_rubrics (
    id,
    tenant_id,
    name,
    version,
    criteria_json,
    is_active
) VALUES (
    $1,
    $2,
    $3,
    $4,
    $5,
    $6
)
ON CONFLICT (tenant_id, name, version) DO NOTHING;

-- name: UpsertDemoCall :exec
INSERT INTO calls (
    id,
    tenant_id,
    external_ref,
    agent_name,
    language,
    status,
    audio_object_key,
    duration_ms,
    talk_ratio,
    overall_score,
    completed_at
) VALUES (
    $1,
    $2,
    sqlc.narg('external_ref')::text,
    $3,
    $4,
    $5,
    sqlc.narg('audio_object_key')::text,
    sqlc.narg('duration_ms')::integer,
    sqlc.narg('talk_ratio')::double precision,
    sqlc.narg('overall_score')::double precision,
    sqlc.narg('completed_at')::timestamptz
)
ON CONFLICT (id) DO NOTHING;

-- name: UpsertDemoSegment :exec
INSERT INTO transcript_segments (
    id,
    call_id,
    tenant_id,
    seq_id,
    speaker,
    start_ms,
    end_ms,
    text,
    confidence
) VALUES (
    $1,
    $2,
    $3,
    $4,
    $5,
    $6,
    $7,
    $8,
    sqlc.narg('confidence')::double precision
)
ON CONFLICT (call_id, seq_id) DO NOTHING;

-- name: UpsertDemoScorecard :exec
INSERT INTO qa_scorecards (
    id,
    call_id,
    tenant_id,
    rubric_id,
    idempotency_key,
    overall_score,
    sentiment,
    summary,
    findings_json,
    model_name,
    processing_ms
) VALUES (
    $1,
    $2,
    $3,
    $4,
    $5,
    $6,
    $7,
    $8,
    $9,
    $10,
    $11
)
ON CONFLICT (idempotency_key) DO NOTHING;

-- name: UpsertDemoWebhookEndpoint :exec
INSERT INTO webhook_endpoints (
    id,
    tenant_id,
    url,
    signing_secret,
    is_active
) VALUES (
    $1,
    $2,
    $3,
    $4,
    $5
)
ON CONFLICT (id) DO NOTHING;

-- name: UpsertDemoWebhookDelivery :exec
INSERT INTO webhook_deliveries (
    id,
    tenant_id,
    endpoint_id,
    call_id,
    event_type,
    payload,
    http_status,
    latency_ms,
    attempt,
    status
) VALUES (
    $1,
    $2,
    $3,
    sqlc.narg('call_id')::uuid,
    $4,
    $5,
    sqlc.narg('http_status')::integer,
    sqlc.narg('latency_ms')::integer,
    $6,
    $7
)
ON CONFLICT (id) DO NOTHING;

-- name: UpsertDemoDLQJob :exec
INSERT INTO dlq_jobs (
    id,
    tenant_id,
    call_id,
    stream_message_id,
    payload,
    error_message,
    attempts
) VALUES (
    $1,
    $2,
    sqlc.narg('call_id')::uuid,
    $3,
    $4,
    $5,
    $6
)
ON CONFLICT (id) DO NOTHING;

-- name: ListDemoSeededCalls :many
SELECT
    id,
    external_ref,
    agent_name,
    language,
    status,
    overall_score,
    created_at
FROM calls
WHERE tenant_id = $1
ORDER BY created_at ASC, id ASC;
