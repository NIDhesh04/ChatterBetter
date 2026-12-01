-- name: CreateTenant :one
INSERT INTO tenants (
    name,
    plan_tier,
    rate_limit_rpm
) VALUES (
    $1,
    $2,
    $3
)
RETURNING *;

-- name: GetTenantByID :one
SELECT *
FROM tenants
WHERE id = $1;

-- name: GetTenantByName :one
SELECT *
FROM tenants
WHERE name = $1
LIMIT 1;

-- name: GetAPIKeyAuthByHash :one
-- Auth lookup resolves tenant_id from the presented SHA-256 API key hash.
SELECT
    ak.id AS api_key_id,
    ak.tenant_id,
    ak.key_prefix,
    ak.revoked_at,
    t.name AS tenant_name,
    t.plan_tier,
    t.rate_limit_rpm
FROM api_keys ak
INNER JOIN tenants t ON t.id = ak.tenant_id
WHERE ak.key_hash = $1
  AND ak.revoked_at IS NULL
LIMIT 1;

-- name: ListAPIKeysByTenant :many
SELECT
    id,
    tenant_id,
    name,
    key_prefix,
    revoked_at,
    created_at
FROM api_keys
WHERE tenant_id = $1
ORDER BY created_at DESC, id DESC;

-- name: CreateAPIKey :one
INSERT INTO api_keys (
    tenant_id,
    name,
    key_prefix,
    key_hash
) VALUES (
    $1,
    $2,
    $3,
    $4
)
RETURNING id, tenant_id, name, key_prefix, revoked_at, created_at;

-- name: RevokeAPIKey :one
UPDATE api_keys
SET revoked_at = now()
WHERE id = $1
  AND tenant_id = $2
  AND revoked_at IS NULL
RETURNING id, tenant_id, name, key_prefix, revoked_at, created_at;
