-- name: ListRubricsByTenant :many
SELECT *
FROM qa_rubrics
WHERE tenant_id = $1
  AND (sqlc.arg('include_inactive')::boolean = true OR is_active = true)
  AND (sqlc.narg('name')::text IS NULL OR name = sqlc.narg('name')::text)
ORDER BY name ASC, version DESC;

-- name: GetRubricByID :one
SELECT *
FROM qa_rubrics
WHERE id = $1
  AND tenant_id = $2;

-- name: GetActiveRubricByTenant :one
SELECT *
FROM qa_rubrics
WHERE tenant_id = $1
  AND is_active = true
ORDER BY created_at DESC, version DESC
LIMIT 1;

-- name: GetLatestRubricVersionByName :one
SELECT *
FROM qa_rubrics
WHERE tenant_id = $1
  AND name = $2
ORDER BY version DESC
LIMIT 1;

-- name: DeactivateRubricVersionsByName :exec
UPDATE qa_rubrics
SET is_active = false
WHERE tenant_id = $1
  AND name = $2
  AND is_active = true;

-- name: CreateRubric :one
INSERT INTO qa_rubrics (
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
    $5
)
RETURNING *;

-- name: GetScorecardByCallID :one
SELECT *
FROM qa_scorecards
WHERE call_id = $1
  AND tenant_id = $2;

-- name: ListOverridesByScorecard :many
SELECT *
FROM qa_overrides
WHERE scorecard_id = $1
  AND tenant_id = $2
ORDER BY created_at ASC, id ASC;

-- name: CreateOverride :one
INSERT INTO qa_overrides (
    scorecard_id,
    tenant_id,
    reviewer_name,
    criterion_id,
    ai_score,
    human_score,
    note
) VALUES (
    $1,
    $2,
    $3,
    $4,
    $5,
    $6,
    $7
)
RETURNING *;

-- name: GetRubricCalibrationStats :one
SELECT
    COUNT(DISTINCT qs.id)::bigint AS scored_calls,
    COUNT(qo.id)::bigint AS override_count,
    COALESCE(AVG(ABS(qo.human_score - qo.ai_score)), 0.0)::double precision AS avg_score_drift
FROM qa_scorecards qs
LEFT JOIN qa_overrides qo
    ON qo.scorecard_id = qs.id
   AND qo.tenant_id = qs.tenant_id
WHERE qs.tenant_id = $1
  AND qs.rubric_id = $2;
