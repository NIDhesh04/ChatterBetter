package middleware

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"strings"
	"time"

	"github.com/chatterbetter/chatterbetter/gateway/internal/repository"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/redis/go-redis/v9"
)

const (
	apiKeyCacheTTL     = 5 * time.Minute
	apiKeyCachePrefix  = "apikey:"
	revokedKeyPrefix   = "apikey_revoked:"
	apiKeySecretPrefix = "cb_live_"
)

// APIKeyAuth validates `Authorization: Bearer cb_live_...` using a 5-minute Redis
// cache backed by PostgreSQL SHA-256 hash lookups.
func APIKeyAuth(store *repository.Store, rdb *redis.Client) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			rawAuth := strings.TrimSpace(r.Header.Get("Authorization"))
			if rawAuth == "" {
				WriteError(w, r, http.StatusUnauthorized, "UNAUTHORIZED", "missing Authorization header")
				return
			}

			parts := strings.SplitN(rawAuth, " ", 2)
			if len(parts) != 2 || !strings.EqualFold(parts[0], "Bearer") {
				WriteError(w, r, http.StatusUnauthorized, "UNAUTHORIZED", "Authorization header must use Bearer scheme")
				return
			}

			secret := strings.TrimSpace(parts[1])
			if !strings.HasPrefix(secret, apiKeySecretPrefix) || len(secret) <= len(apiKeySecretPrefix) {
				WriteError(w, r, http.StatusUnauthorized, "UNAUTHORIZED", "invalid API key format")
				return
			}

			tc, err := ResolveAPIKey(r.Context(), store, rdb, secret)
			if err != nil {
				if errors.Is(err, pgx.ErrNoRows) {
					WriteError(w, r, http.StatusUnauthorized, "UNAUTHORIZED", "invalid or revoked API key")
					return
				}
				Logger(r.Context()).Error("api_key_auth_failed", slog.String("error", err.Error()))
				WriteError(w, r, http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "authentication backend unavailable")
				return
			}

			ctx := WithTenant(r.Context(), tc)
			ctx = WithLogger(ctx, Logger(ctx).With(slog.String("tenant_id", tc.TenantID.String())))
			next.ServeHTTP(w, r.WithContext(ctx))
		})
	}
}

// ResolveAPIKey looks up a plaintext cb_live_... key via Redis cache (5m TTL) or Postgres.
func ResolveAPIKey(ctx context.Context, store *repository.Store, rdb *redis.Client, secret string) (TenantContext, error) {
	hash := HashAPIKey(secret)
	cacheKey := apiKeyCachePrefix + hash

	if rdb != nil {
		if cached, err := rdb.Get(ctx, cacheKey).Bytes(); err == nil {
			var tc TenantContext
			if jsonErr := json.Unmarshal(cached, &tc); jsonErr == nil {
				revoked, revErr := rdb.Exists(ctx, revokedKeyPrefix+tc.APIKeyID.String()).Result()
				if revErr == nil && revoked > 0 {
					_ = rdb.Del(ctx, cacheKey).Err()
					return TenantContext{}, pgx.ErrNoRows
				}
				return tc, nil
			}
		}
	}

	row, err := store.GetAPIKeyAuthByHash(ctx, hash)
	if err != nil {
		return TenantContext{}, err
	}

	tc := TenantContext{
		APIKeyID:     row.ApiKeyID,
		TenantID:     row.TenantID,
		TenantName:   row.TenantName,
		PlanTier:     row.PlanTier,
		RateLimitRPM: row.RateLimitRpm,
	}

	if rdb != nil {
		if b, marshalErr := json.Marshal(tc); marshalErr == nil {
			_ = rdb.Set(ctx, cacheKey, b, apiKeyCacheTTL).Err()
		}
	}
	return tc, nil
}

// MarkKeyRevoked immediately invalidates a cached API key across gateway instances
// for the duration of the 5-minute auth cache TTL.
func MarkKeyRevoked(ctx context.Context, rdb *redis.Client, apiKeyID uuid.UUID) {
	if rdb == nil {
		return
	}
	_ = rdb.Set(ctx, revokedKeyPrefix+apiKeyID.String(), "1", apiKeyCacheTTL).Err()
}
