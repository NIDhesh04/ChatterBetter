package middleware

import (
	"context"
	"fmt"
	"log/slog"
	"math"
	"net/http"
	"strconv"
	"time"

	"github.com/chatterbetter/chatterbetter/gateway/internal/metrics"
	"github.com/google/uuid"
	"github.com/redis/go-redis/v9"
)

const slidingWindowSizeMs int64 = 60_000

// Atomic Redis Lua sliding-window rate limiter using a sorted set keyed by
// rl:{tenant_id}:{endpoint_group}.
// KEYS[1] = rate limit key
// ARGV[1] = now_ms
// ARGV[2] = window_ms (60000)
// ARGV[3] = limit
// ARGV[4] = unique member (now_ms + random/seq)
// Returns: {allowed (0|1), remaining, reset_ms}
var slidingWindowLua = redis.NewScript(`
local key = KEYS[1]
local now_ms = tonumber(ARGV[1])
local window_ms = tonumber(ARGV[2])
local limit = tonumber(ARGV[3])
local member = ARGV[4]
local cutoff = now_ms - window_ms

redis.call('ZREMRANGEBYSCORE', key, '-inf', cutoff)
local count = redis.call('ZCARD', key)

if count >= limit then
	local oldest = redis.call('ZRANGE', key, 0, 0, 'WITHSCORES')
	local reset_ms = now_ms + window_ms
	if oldest[2] ~= nil then
		reset_ms = tonumber(oldest[2]) + window_ms
	end
	redis.call('PEXPIRE', key, window_ms)
	return {0, 0, reset_ms}
end

redis.call('ZADD', key, now_ms, member)
redis.call('PEXPIRE', key, window_ms)
local remaining = limit - count - 1
if remaining < 0 then
	remaining = 0
end
local oldest = redis.call('ZRANGE', key, 0, 0, 'WITHSCORES')
local reset_ms = now_ms + window_ms
if oldest[2] ~= nil then
	reset_ms = tonumber(oldest[2]) + window_ms
end
return {1, remaining, reset_ms}
`)

// RateLimitResult reports the outcome of a sliding-window check.
type RateLimitResult struct {
	Allowed       bool
	Limit         int64
	Remaining     int64
	ResetUnix     int64
	RetryAfterSec int64
}

// RateLimiter enforces per-tenant sliding-window quotas via Redis Lua.
type RateLimiter struct {
	rdb *redis.Client
}

// NewRateLimiter creates a Redis-backed RateLimiter.
func NewRateLimiter(rdb *redis.Client) *RateLimiter {
	return &RateLimiter{rdb: rdb}
}

// Check consumes one request token for (tenantID, endpointGroup) against limitRPM.
func (rl *RateLimiter) Check(ctx context.Context, tenantID uuid.UUID, endpointGroup string, limitRPM int32) (RateLimitResult, error) {
	if limitRPM <= 0 {
		limitRPM = 120
	}
	now := time.Now().UTC()
	nowMs := now.UnixMilli()
	key := fmt.Sprintf("rl:%s:%s", tenantID.String(), endpointGroup)
	member := fmt.Sprintf("%d:%s", nowMs, uuid.NewString())

	vals, err := slidingWindowLua.Run(ctx, rl.rdb, []string{key}, nowMs, slidingWindowSizeMs, int64(limitRPM), member).Int64Slice()
	if err != nil {
		return RateLimitResult{}, fmt.Errorf("run sliding window lua: %w", err)
	}
	if len(vals) != 3 {
		return RateLimitResult{}, fmt.Errorf("unexpected lua result length: %d", len(vals))
	}

	allowed := vals[0] == 1
	remaining := vals[1]
	resetMs := vals[2]
	resetUnix := int64(math.Ceil(float64(resetMs) / 1000.0))
	retryAfterSec := int64(math.Ceil(float64(resetMs-nowMs) / 1000.0))
	if retryAfterSec < 1 {
		retryAfterSec = 1
	}

	return RateLimitResult{
		Allowed:       allowed,
		Limit:         int64(limitRPM),
		Remaining:     remaining,
		ResetUnix:     resetUnix,
		RetryAfterSec: retryAfterSec,
	}, nil
}

// Peek returns remaining quota in the current 60s window without consuming a token.
func (rl *RateLimiter) Peek(ctx context.Context, tenantID uuid.UUID, endpointGroup string, limitRPM int32) (RateLimitResult, error) {
	if limitRPM <= 0 {
		limitRPM = 120
	}
	now := time.Now().UTC()
	nowMs := now.UnixMilli()
	cutoff := nowMs - slidingWindowSizeMs
	key := fmt.Sprintf("rl:%s:%s", tenantID.String(), endpointGroup)

	pipe := rl.rdb.TxPipeline()
	pipe.ZRemRangeByScore(ctx, key, "-inf", strconv.FormatInt(cutoff, 10))
	countCmd := pipe.ZCard(ctx, key)
	oldestCmd := pipe.ZRangeWithScores(ctx, key, 0, 0)
	if _, err := pipe.Exec(ctx); err != nil {
		return RateLimitResult{}, err
	}

	count := countCmd.Val()
	remaining := int64(limitRPM) - count
	if remaining < 0 {
		remaining = 0
	}
	resetMs := nowMs + slidingWindowSizeMs
	if oldest := oldestCmd.Val(); len(oldest) > 0 {
		resetMs = int64(oldest[0].Score) + slidingWindowSizeMs
	}

	return RateLimitResult{
		Allowed:   remaining > 0,
		Limit:     int64(limitRPM),
		Remaining: remaining,
		ResetUnix: int64(math.Ceil(float64(resetMs) / 1000.0)),
	}, nil
}

// RateLimitMiddleware enforces per-tenant RPM limits and sets standard X-RateLimit-* headers.
func RateLimitMiddleware(limiter *RateLimiter, endpointGroup string, m *metrics.Metrics) func(http.Handler) http.Handler {
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			tc, ok := Tenant(r.Context())
			if !ok {
				WriteError(w, r, http.StatusUnauthorized, "UNAUTHORIZED", "tenant context missing")
				return
			}

			res, err := limiter.Check(r.Context(), tc.TenantID, endpointGroup, tc.RateLimitRPM)
			if err != nil {
				Logger(r.Context()).Error("rate_limit_check_failed", slog.String("error", err.Error()))
				WriteError(w, r, http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "rate limiter unavailable")
				return
			}

			w.Header().Set("X-RateLimit-Limit", strconv.FormatInt(res.Limit, 10))
			w.Header().Set("X-RateLimit-Remaining", strconv.FormatInt(res.Remaining, 10))
			w.Header().Set("X-RateLimit-Reset", strconv.FormatInt(res.ResetUnix, 10))

			if !res.Allowed {
				if m != nil {
					m.RateLimitRejections.Inc()
				}
				w.Header().Set("Retry-After", strconv.FormatInt(res.RetryAfterSec, 10))
				WriteError(w, r, http.StatusTooManyRequests, "RATE_LIMIT_EXCEEDED", "per-tenant rate limit exceeded")
				return
			}

			next.ServeHTTP(w, r)
		})
	}
}
