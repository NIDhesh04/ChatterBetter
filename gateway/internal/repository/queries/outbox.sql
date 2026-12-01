-- name: InsertOutboxEvent :one
INSERT INTO outbox_events (
    aggregate_id,
    event_type,
    payload,
    status
) VALUES (
    $1,
    $2,
    $3,
    'pending'
)
RETURNING *;

-- name: ClaimPendingOutboxEvents :many
SELECT *
FROM outbox_events
WHERE status = 'pending'
ORDER BY created_at ASC
LIMIT $1
FOR UPDATE SKIP LOCKED;

-- name: MarkOutboxEventPublished :one
UPDATE outbox_events
SET
    status = 'published',
    published_at = now()
WHERE id = $1
RETURNING *;

-- name: MarkOutboxEventFailed :one
UPDATE outbox_events
SET status = 'failed'
WHERE id = $1
RETURNING *;

-- name: GetOldestPendingOutboxAgeSeconds :one
SELECT COALESCE(
    EXTRACT(EPOCH FROM (now() - MIN(created_at))),
    0.0
)::double precision AS lag_seconds
FROM outbox_events
WHERE status = 'pending';
