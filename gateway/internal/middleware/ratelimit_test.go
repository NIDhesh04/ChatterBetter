package middleware_test

import (
	"context"
	"net/http"
	"net/http/httptest"
	"os"
	"testing"

	"github.com/chatterbetter/chatterbetter/gateway/internal/metrics"
	"github.com/chatterbetter/chatterbetter/gateway/internal/middleware"
	"github.com/chatterbetter/chatterbetter/gateway/internal/repository"
	"github.com/chatterbetter/chatterbetter/gateway/internal/repository/sqlcgen"
	"github.com/google/uuid"
	"github.com/redis/go-redis/v9"
)

func testRedisClient(t *testing.T) *redis.Client {
	t.Helper()
	url := os.Getenv("TEST_REDIS_URL")
	if url == "" {
		url = "redis://redis:6379/0"
	}
	opts, err := redis.ParseURL(url)
	if err != nil {
		t.Fatalf("parse redis url: %v", err)
	}
	rdb := redis.NewClient(opts)
	if err := rdb.Ping(context.Background()).Err(); err != nil {
		t.Fatalf("ping redis: %v", err)
	}
	return rdb
}

func testDBURL() string {
	if v := os.Getenv("TEST_DATABASE_URL"); v != "" {
		return v
	}
	return "postgres://chatterbetter:chatterbetter_dev_pw@postgres:5432/chatterbetter?sslmode=disable"
}

func TestRedisLuaSlidingWindowRateLimiter(t *testing.T) {
	rdb := testRedisClient(t)
	defer func() { _ = rdb.Close() }()

	ctx := context.Background()
	tenantA := uuid.New()
	tenantB := uuid.New()
	defer func() {
		_ = rdb.Del(ctx, "rl:"+tenantA.String()+":calls_write", "rl:"+tenantB.String()+":calls_write").Err()
	}()

	limiter := middleware.NewRateLimiter(rdb)
	m := metrics.NewMetrics()

	handler := middleware.RateLimitMiddleware(limiter, "calls_write", m)(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(http.StatusOK)
	}))

	makeReq := func(tenantID uuid.UUID) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodPost, "/v1/calls", nil)
		req = req.WithContext(middleware.WithTenant(req.Context(), middleware.TenantContext{
			TenantID:     tenantID,
			RateLimitRPM: 3,
		}))
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)
		return rec
	}

	expectedRemaining := []string{"2", "1", "0"}
	for i := 0; i < 3; i++ {
		rec := makeReq(tenantA)
		if rec.Code != http.StatusOK {
			t.Fatalf("request %d: expected 200, got %d", i+1, rec.Code)
		}
		if rec.Header().Get("X-RateLimit-Limit") != "3" {
			t.Fatalf("expected X-RateLimit-Limit=3, got %q", rec.Header().Get("X-RateLimit-Limit"))
		}
		if rec.Header().Get("X-RateLimit-Remaining") != expectedRemaining[i] {
			t.Fatalf("request %d: expected remaining %s, got %q", i+1, expectedRemaining[i], rec.Header().Get("X-RateLimit-Remaining"))
		}
	}

	rec429 := makeReq(tenantA)
	if rec429.Code != http.StatusTooManyRequests {
		t.Fatalf("expected 429 on 4th request, got %d", rec429.Code)
	}
	if rec429.Header().Get("Retry-After") == "" {
		t.Fatal("expected Retry-After header on 429")
	}

	// Tenant B must have its own independent sliding window.
	recB := makeReq(tenantB)
	if recB.Code != http.StatusOK {
		t.Fatalf("expected 200 for Tenant B, got %d", recB.Code)
	}
}

func TestAPIKeyAuthCacheAndRevocation(t *testing.T) {
	ctx := context.Background()
	rdb := testRedisClient(t)
	defer func() { _ = rdb.Close() }()

	pool, err := repository.NewPool(ctx, testDBURL())
	if err != nil {
		t.Fatalf("connect postgres: %v", err)
	}
	defer pool.Close()
	store := repository.NewStore(pool)

	tenant, err := store.CreateTenant(ctx, sqlcgen.CreateTenantParams{
		Name:         "auth-test-" + uuid.NewString(),
		PlanTier:     "starter",
		RateLimitRpm: 60,
	})
	if err != nil {
		t.Fatalf("create tenant: %v", err)
	}
	defer func() {
		_, _ = pool.Exec(context.Background(), "DELETE FROM tenants WHERE id = $1", tenant.ID)
	}()

	secret := "cb_live_" + uuid.NewString()
	hash := middleware.HashAPIKey(secret)
	keyRow, err := store.CreateAPIKey(ctx, sqlcgen.CreateAPIKeyParams{
		TenantID:  tenant.ID,
		Name:      "Auth Test Key",
		KeyPrefix: secret[:12],
		KeyHash:   hash,
	})
	if err != nil {
		t.Fatalf("create api key: %v", err)
	}
	defer func() {
		_ = rdb.Del(context.Background(), "apikey:"+hash, "apikey_revoked:"+keyRow.ID.String()).Err()
	}()

	protected := middleware.APIKeyAuth(store, rdb)(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		tc, ok := middleware.Tenant(r.Context())
		if !ok || tc.TenantID != tenant.ID {
			w.WriteHeader(http.StatusInternalServerError)
			return
		}
		w.WriteHeader(http.StatusOK)
	}))

	// 1st call populates Redis cache; 2nd call hits cache.
	for i := 0; i < 2; i++ {
		req := httptest.NewRequest(http.MethodGet, "/v1/calls", nil)
		req.Header.Set("Authorization", "Bearer "+secret)
		rec := httptest.NewRecorder()
		protected.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("call %d: expected 200, got %d", i+1, rec.Code)
		}
	}

	exists, err := rdb.Exists(ctx, "apikey:"+hash).Result()
	if err != nil || exists != 1 {
		t.Fatalf("expected Redis API key cache entry, got exists=%d err=%v", exists, err)
	}

	// Revoke in DB and mark revoked in Redis -> immediate 401.
	_, err = store.RevokeAPIKey(ctx, sqlcgen.RevokeAPIKeyParams{ID: keyRow.ID, TenantID: tenant.ID})
	if err != nil {
		t.Fatalf("revoke api key: %v", err)
	}
	middleware.MarkKeyRevoked(ctx, rdb, keyRow.ID)

	reqRevoked := httptest.NewRequest(http.MethodGet, "/v1/calls", nil)
	reqRevoked.Header.Set("Authorization", "Bearer "+secret)
	recRevoked := httptest.NewRecorder()
	protected.ServeHTTP(recRevoked, reqRevoked)
	if recRevoked.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 after revocation, got %d", recRevoked.Code)
	}
}
