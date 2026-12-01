-- name: CreateCall :one
INSERT INTO calls (
    tenant_id,
    external_ref,
    agent_name,
    language,
    status
) VALUES (
    $1,
    sqlc.narg('external_ref')::text,
    $2,
    $3,
    'ingesting'
)
RETURNING *;

-- name: GetCallByID :one
SELECT *
FROM calls
WHERE id = $1
  AND tenant_id = $2;

-- name: MarkCallQueued :one
UPDATE calls
SET
    status = 'queued',
    audio_object_key = COALESCE(sqlc.narg('audio_object_key')::text, audio_object_key),
    duration_ms = COALESCE(sqlc.narg('duration_ms')::integer, duration_ms)
WHERE id = $1
  AND tenant_id = $2
  AND status = 'ingesting'
RETURNING *;

-- name: MarkCallQueuedFromDLQ :one
UPDATE calls
SET status = 'queued'
WHERE id = $1
  AND tenant_id = $2
  AND status = 'failed'
RETURNING *;

-- name: UpdateCallOverallScore :one
UPDATE calls
SET overall_score = $3
WHERE id = $1
  AND tenant_id = $2
RETURNING *;

-- name: ListCallsKeyset :many
SELECT
    c.id,
    c.tenant_id,
    c.external_ref,
    c.agent_name,
    c.language,
    c.status,
    c.audio_object_key,
    c.duration_ms,
    c.talk_ratio,
    c.overall_score,
    c.created_at,
    c.completed_at,
    qs.sentiment AS scorecard_sentiment,
    qs.findings_json AS scorecard_findings_json
FROM calls c
LEFT JOIN qa_scorecards qs
    ON qs.call_id = c.id
   AND qs.tenant_id = c.tenant_id
WHERE c.tenant_id = sqlc.arg('tenant_id')::uuid
  AND (sqlc.narg('status')::text IS NULL OR c.status = sqlc.narg('status')::text)
  AND (sqlc.narg('sentiment')::text IS NULL OR qs.sentiment = sqlc.narg('sentiment')::text)
  AND (sqlc.narg('min_score')::double precision IS NULL OR c.overall_score >= sqlc.narg('min_score')::double precision)
  AND (sqlc.narg('max_score')::double precision IS NULL OR c.overall_score <= sqlc.narg('max_score')::double precision)
  AND (
      sqlc.narg('flag_type')::text IS NULL
      OR qs.findings_json @> jsonb_build_object('flags', jsonb_build_array(jsonb_build_object('type', sqlc.narg('flag_type')::text)))
  )
  AND (sqlc.narg('created_from')::timestamptz IS NULL OR c.created_at >= sqlc.narg('created_from')::timestamptz)
  AND (sqlc.narg('created_to')::timestamptz IS NULL OR c.created_at <= sqlc.narg('created_to')::timestamptz)
  AND (
      sqlc.narg('search_query')::text IS NULL
      OR EXISTS (
          SELECT 1
          FROM transcript_segments ts
          WHERE ts.call_id = c.id
            AND ts.tenant_id = c.tenant_id
            AND ts.tsv @@ websearch_to_tsquery('simple', sqlc.narg('search_query')::text)
      )
  )
  AND (
      sqlc.narg('cursor_created_at')::timestamptz IS NULL
      OR (c.created_at, c.id) < (sqlc.narg('cursor_created_at')::timestamptz, sqlc.narg('cursor_id')::uuid)
  )
ORDER BY c.created_at DESC, c.id DESC
LIMIT sqlc.arg('page_limit')::integer;

-- name: InsertTranscriptSegment :one
INSERT INTO transcript_segments (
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
    sqlc.narg('confidence')::double precision
)
ON CONFLICT (call_id, seq_id) DO UPDATE
SET
    speaker = EXCLUDED.speaker,
    start_ms = EXCLUDED.start_ms,
    end_ms = EXCLUDED.end_ms,
    text = EXCLUDED.text,
    confidence = EXCLUDED.confidence
WHERE transcript_segments.tenant_id = EXCLUDED.tenant_id
RETURNING id, call_id, tenant_id, seq_id, speaker, start_ms, end_ms, text, confidence, created_at;

-- name: BatchInsertTranscriptSegments :copyfrom
INSERT INTO transcript_segments (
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
    $8
);

-- name: ListTranscriptSegmentsByCall :many
SELECT
    id,
    call_id,
    tenant_id,
    seq_id,
    speaker,
    start_ms,
    end_ms,
    text,
    confidence,
    created_at
FROM transcript_segments
WHERE call_id = $1
  AND tenant_id = $2
ORDER BY seq_id ASC;
