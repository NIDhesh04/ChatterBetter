-- name: ListWebhookEndpointsByTenant :many
SELECT *
FROM webhook_endpoints
WHERE tenant_id = $1
ORDER BY created_at DESC, id DESC;

-- name: GetWebhookEndpointByID :one
SELECT *
FROM webhook_endpoints
WHERE id = $1
  AND tenant_id = $2;

-- name: CreateWebhookEndpoint :one
INSERT INTO webhook_endpoints (
    tenant_id,
    url,
    signing_secret,
    is_active
) VALUES (
    $1,
    $2,
    $3,
    $4
)
RETURNING *;

-- name: DeleteWebhookEndpoint :execrows
DELETE FROM webhook_endpoints
WHERE id = $1
  AND tenant_id = $2;

-- name: ListWebhookDeliveriesKeyset :many
SELECT
    wd.id,
    wd.tenant_id,
    wd.endpoint_id,
    we.url AS endpoint_url,
    we.signing_secret AS endpoint_signing_secret,
    wd.call_id,
    wd.event_type,
    wd.payload,
    wd.http_status,
    wd.latency_ms,
    wd.attempt,
    wd.status,
    wd.created_at
FROM webhook_deliveries wd
INNER JOIN webhook_endpoints we
    ON we.id = wd.endpoint_id
   AND we.tenant_id = wd.tenant_id
WHERE wd.tenant_id = sqlc.arg('tenant_id')::uuid
  AND (sqlc.narg('status')::text IS NULL OR wd.status = sqlc.narg('status')::text)
  AND (sqlc.narg('call_id')::uuid IS NULL OR wd.call_id = sqlc.narg('call_id')::uuid)
  AND (
      sqlc.narg('cursor_created_at')::timestamptz IS NULL
      OR (wd.created_at, wd.id) < (sqlc.narg('cursor_created_at')::timestamptz, sqlc.narg('cursor_id')::uuid)
  )
ORDER BY wd.created_at DESC, wd.id DESC
LIMIT sqlc.arg('page_limit')::integer;

-- name: GetWebhookDeliveryByID :one
SELECT
    wd.*,
    we.url AS endpoint_url,
    we.signing_secret AS endpoint_signing_secret
FROM webhook_deliveries wd
INNER JOIN webhook_endpoints we
    ON we.id = wd.endpoint_id
   AND we.tenant_id = wd.tenant_id
WHERE wd.id = $1
  AND wd.tenant_id = $2;

-- name: CreateWebhookDelivery :one
INSERT INTO webhook_deliveries (
    tenant_id,
    endpoint_id,
    call_id,
    event_type,
    payload,
    attempt,
    status
) VALUES (
    $1,
    $2,
    sqlc.narg('call_id')::uuid,
    $3,
    $4,
    $5,
    'pending'
)
RETURNING *;

-- name: ListDLQJobsKeyset :many
SELECT *
FROM dlq_jobs
WHERE tenant_id = sqlc.arg('tenant_id')::uuid
  AND (sqlc.arg('include_resolved')::boolean = true OR resolved_at IS NULL)
  AND (
      sqlc.narg('cursor_created_at')::timestamptz IS NULL
      OR (created_at, id) < (sqlc.narg('cursor_created_at')::timestamptz, sqlc.narg('cursor_id')::uuid)
  )
ORDER BY created_at DESC, id DESC
LIMIT sqlc.arg('page_limit')::integer;

-- name: GetDLQJobByID :one
SELECT *
FROM dlq_jobs
WHERE id = $1
  AND tenant_id = $2;

-- name: ResolveDLQJob :one
UPDATE dlq_jobs
SET resolved_at = now()
WHERE id = $1
  AND tenant_id = $2
  AND resolved_at IS NULL
RETURNING *;
