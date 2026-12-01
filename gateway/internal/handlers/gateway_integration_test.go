package handlers_test

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"os"
	"testing"

	"github.com/chatterbetter/chatterbetter/gateway/internal/config"
	"github.com/chatterbetter/chatterbetter/gateway/internal/handlers"
	"github.com/chatterbetter/chatterbetter/gateway/internal/metrics"
	"github.com/chatterbetter/chatterbetter/gateway/internal/middleware"
	"github.com/chatterbetter/chatterbetter/gateway/internal/repository"
	"github.com/chatterbetter/chatterbetter/gateway/internal/repository/sqlcgen"
	"github.com/chatterbetter/chatterbetter/gateway/internal/storage"
	"github.com/chatterbetter/chatterbetter/gateway/internal/ws"
	"github.com/google/uuid"
	"github.com/redis/go-redis/v9"
)

func testEnv(key, fallback string) string {
	if v := os.Getenv(key); v != "" {
		return v
	}
	return fallback
}

func setupTestServer(t *testing.T, seedDemo bool) (*httptest.Server, *repository.Store, *redis.Client, *storage.MinIOStorage, func()) {
	t.Helper()
	ctx := context.Background()

	cfg := config.Config{
		Port:              "8080",
		PublicURL:         "http://localhost:8080",
		DatabaseURL:       testEnv("TEST_DATABASE_URL", "postgres://chatterbetter:chatterbetter_dev_pw@postgres:5432/chatterbetter?sslmode=disable"),
		RedisURL:          testEnv("TEST_REDIS_URL", "redis://redis:6379/0"),
		S3Endpoint:        testEnv("TEST_S3_ENDPOINT", "http://minio:9000"),
		S3PublicEndpoint:  testEnv("TEST_S3_ENDPOINT", "http://minio:9000"),
		S3Bucket:          testEnv("S3_BUCKET", "chatterbetter-audio"),
		S3Region:          "us-east-1",
		S3AccessKey:       testEnv("MINIO_ROOT_USER", "chatterbetter_minio"),
		S3SecretKey:       testEnv("MINIO_ROOT_PASSWORD", "chatterbetter_minio_pw"),
		StreamTokenSecret: "integration-test-secret",
		SeedDemoData:      seedDemo,
		CORSAllowedOrigin: "*",
	}

	pool, err := repository.NewPool(ctx, cfg.DatabaseURL)
	if err != nil {
		t.Fatalf("connect postgres: %v", err)
	}
	store := repository.NewStore(pool)

	redisOpts, err := redis.ParseURL(cfg.RedisURL)
	if err != nil {
		pool.Close()
		t.Fatalf("parse redis: %v", err)
	}
	rdb := redis.NewClient(redisOpts)
	if err := rdb.Ping(ctx).Err(); err != nil {
		_ = rdb.Close()
		pool.Close()
		t.Fatalf("ping redis: %v", err)
	}

	objStorage, err := storage.NewMinIOStorage(cfg.S3Endpoint, cfg.S3PublicEndpoint, cfg.S3AccessKey, cfg.S3SecretKey, cfg.S3Bucket, cfg.S3Region)
	if err != nil {
		_ = rdb.Close()
		pool.Close()
		t.Fatalf("minio init: %v", err)
	}
	if err := objStorage.EnsureBucket(ctx); err != nil {
		_ = rdb.Close()
		pool.Close()
		t.Fatalf("minio ensure bucket: %v", err)
	}

	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	m := metrics.NewMetrics()
	limiter := middleware.NewRateLimiter(rdb)
	tokens := middleware.NewStreamTokenManager(cfg.StreamTokenSecret)
	hub := ws.NewHub(store, rdb, objStorage, tokens, limiter, m, logger)

	srv := handlers.NewServer(cfg, store, rdb, objStorage, tokens, limiter, m, hub, logger)
	ts := httptest.NewServer(srv.Handler())

	cleanup := func() {
		ts.Close()
		_ = hub.Shutdown(context.Background())
		_ = rdb.Close()
		pool.Close()
	}
	return ts, store, rdb, objStorage, cleanup
}

func doJSONReq(t *testing.T, method, url, bearer string, body any) *http.Response {
	t.Helper()
	var r io.Reader
	if body != nil {
		b, err := json.Marshal(body)
		if err != nil {
			t.Fatalf("marshal body: %v", err)
		}
		r = bytes.NewReader(b)
	}
	req, err := http.NewRequest(method, url, r)
	if err != nil {
		t.Fatalf("new request: %v", err)
	}
	if bearer != "" {
		req.Header.Set("Authorization", "Bearer "+bearer)
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("http %s %s: %v", method, url, err)
	}
	return resp
}

func TestTenantIDORIsolationAndEndToEndAPI(t *testing.T) {
	ts, store, _, _, cleanup := setupTestServer(t, false)
	defer cleanup()

	ctx := context.Background()

	// Health, readiness, metrics
	for _, path := range []string{"/healthz", "/readyz", "/metrics"} {
		resp := doJSONReq(t, http.MethodGet, ts.URL+path, "", nil)
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("GET %s expected 200, got %d", path, resp.StatusCode)
		}
	}

	// Demo endpoint must return 403 DEMO_MODE_DISABLED when SeedDemoData=false
	demoResp := doJSONReq(t, http.MethodPost, ts.URL+"/v1/demo/session", "", map[string]any{})
	defer func() { _ = demoResp.Body.Close() }()
	if demoResp.StatusCode != http.StatusForbidden {
		t.Fatalf("expected 403 when SEED_DEMO_DATA=false, got %d", demoResp.StatusCode)
	}

	// Provision Tenant A and Tenant B
	tenantA, err := store.CreateTenant(ctx, sqlcgen.CreateTenantParams{Name: "Tenant A " + uuid.NewString(), PlanTier: "starter", RateLimitRpm: 120})
	if err != nil {
		t.Fatalf("create tenantA: %v", err)
	}
	tenantB, err := store.CreateTenant(ctx, sqlcgen.CreateTenantParams{Name: "Tenant B " + uuid.NewString(), PlanTier: "starter", RateLimitRpm: 120})
	if err != nil {
		t.Fatalf("create tenantB: %v", err)
	}
	defer func() {
		_, _ = store.Pool().Exec(context.Background(), "DELETE FROM tenants WHERE id IN ($1, $2)", tenantA.ID, tenantB.ID)
	}()

	keyA := "cb_live_tenanta_" + uuid.NewString()
	keyB := "cb_live_tenantb_" + uuid.NewString()
	keyARow, err := store.CreateAPIKey(ctx, sqlcgen.CreateAPIKeyParams{TenantID: tenantA.ID, Name: "Key A", KeyPrefix: keyA[:12], KeyHash: middleware.HashAPIKey(keyA)})
	if err != nil {
		t.Fatalf("create keyA: %v", err)
	}
	if _, err := store.CreateAPIKey(ctx, sqlcgen.CreateAPIKeyParams{TenantID: tenantB.ID, Name: "Key B", KeyPrefix: keyB[:12], KeyHash: middleware.HashAPIKey(keyB)}); err != nil {
		t.Fatalf("create keyB: %v", err)
	}

	// Invalid rubric weights != 100 -> 400 VALIDATION_ERROR
	badRubricResp := doJSONReq(t, http.MethodPost, ts.URL+"/v1/rubrics", keyA, map[string]any{
		"name": "Bad Rubric",
		"criteria": []map[string]any{
			{"criterion_id": "c1", "label": "Greeting", "description": "desc", "weight": 50, "mandatory_compliance": false},
		},
	})
	_ = badRubricResp.Body.Close()
	if badRubricResp.StatusCode != http.StatusBadRequest {
		t.Fatalf("expected 400 for weights != 100, got %d", badRubricResp.StatusCode)
	}

	// Create valid rubric for Tenant A
	rubricResp := doJSONReq(t, http.MethodPost, ts.URL+"/v1/rubrics", keyA, map[string]any{
		"name": "Tenant A QA",
		"criteria": []map[string]any{
			{"criterion_id": "c1", "label": "Verify", "description": "desc", "weight": 60, "mandatory_compliance": true},
			{"criterion_id": "c2", "label": "Close", "description": "desc", "weight": 40, "mandatory_compliance": false},
		},
	})
	var rubricBody struct {
		ID      uuid.UUID `json:"id"`
		Version int32     `json:"version"`
	}
	_ = json.NewDecoder(rubricResp.Body).Decode(&rubricBody)
	_ = rubricResp.Body.Close()
	if rubricResp.StatusCode != http.StatusCreated || rubricBody.Version != 1 {
		t.Fatalf("expected 201 rubric v1, got status=%d version=%d", rubricResp.StatusCode, rubricBody.Version)
	}

	// Publish version 2 via PUT /v1/rubrics/{id}
	putRubricResp := doJSONReq(t, http.MethodPut, ts.URL+"/v1/rubrics/"+rubricBody.ID.String(), keyA, map[string]any{
		"name": "Tenant A QA",
		"criteria": []map[string]any{
			{"criterion_id": "c1", "label": "Verify", "description": "desc", "weight": 50, "mandatory_compliance": true},
			{"criterion_id": "c2", "label": "Close", "description": "desc", "weight": 50, "mandatory_compliance": false},
		},
	})
	var rubricV2 struct {
		ID      uuid.UUID `json:"id"`
		Version int32     `json:"version"`
	}
	_ = json.NewDecoder(putRubricResp.Body).Decode(&rubricV2)
	_ = putRubricResp.Body.Close()
	if putRubricResp.StatusCode != http.StatusOK || rubricV2.Version != 2 {
		t.Fatalf("expected 200 rubric v2, got status=%d version=%d", putRubricResp.StatusCode, rubricV2.Version)
	}

	// Tenant A creates a call
	callResp := doJSONReq(t, http.MethodPost, ts.URL+"/v1/calls", keyA, map[string]any{
		"agent_name": "Agent A",
		"language":   "hi-en",
		"mode":       "audio_pcm",
	})
	var createdCall struct {
		CallID      uuid.UUID `json:"call_id"`
		StreamToken string    `json:"stream_token"`
	}
	_ = json.NewDecoder(callResp.Body).Decode(&createdCall)
	_ = callResp.Body.Close()
	if callResp.StatusCode != http.StatusCreated || createdCall.StreamToken == "" {
		t.Fatalf("expected 201 create call, got %d", callResp.StatusCode)
	}

	// IDOR checks: Tenant B MUST get 404 NOT_FOUND on every Tenant A resource
	idorChecks := []struct {
		method string
		path   string
		body   any
	}{
		{http.MethodGet, "/v1/calls/" + createdCall.CallID.String(), nil},
		{http.MethodPost, "/v1/calls/" + createdCall.CallID.String() + "/override", map[string]any{"reviewer_name": "Mallory", "criterion_id": "c1", "human_score": 10, "note": "x"}},
		{http.MethodPut, "/v1/rubrics/" + rubricV2.ID.String(), map[string]any{"name": "Hack", "criteria": []map[string]any{{"criterion_id": "c1", "label": "L", "description": "D", "weight": 100, "mandatory_compliance": false}}}},
		{http.MethodDelete, "/v1/ops/api-keys/" + keyARow.ID.String(), nil},
	}
	for _, chk := range idorChecks {
		resp := doJSONReq(t, chk.method, ts.URL+chk.path, keyB, chk.body)
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusNotFound {
			t.Fatalf("IDOR %s %s expected 404, got %d", chk.method, chk.path, resp.StatusCode)
		}
	}

	// Tenant B's GET /v1/calls must not return Tenant A's call
	listB := doJSONReq(t, http.MethodGet, ts.URL+"/v1/calls", keyB, nil)
	var listBBody struct {
		Items []json.RawMessage `json:"items"`
	}
	_ = json.NewDecoder(listB.Body).Decode(&listBBody)
	_ = listB.Body.Close()
	if len(listBBody.Items) != 0 {
		t.Fatalf("expected 0 calls for Tenant B, got %d", len(listBBody.Items))
	}
}

func TestDemoSeederAndEndToEndDemoFlows(t *testing.T) {
	ts, store, rdb, _, cleanup := setupTestServer(t, true)
	defer cleanup()

	// Call POST /v1/demo/session twice to confirm idempotency
	var session struct {
		TenantID                 uuid.UUID   `json:"tenant_id"`
		APIKey                   string      `json:"api_key"`
		SeededCalls              []struct {
			ID uuid.UUID `json:"id"`
		} `json:"seeded_calls"`
		SampleDLQJobID           uuid.UUID   `json:"sample_dlq_job_id"`
		SampleWebhookDeliveryIDs []uuid.UUID `json:"sample_webhook_delivery_ids"`
	}
	for i := 0; i < 2; i++ {
		resp := doJSONReq(t, http.MethodPost, ts.URL+"/v1/demo/session", "", map[string]any{})
		if resp.StatusCode != http.StatusOK {
			_ = resp.Body.Close()
			t.Fatalf("demo session %d expected 200, got %d", i+1, resp.StatusCode)
		}
		_ = json.NewDecoder(resp.Body).Decode(&session)
		_ = resp.Body.Close()
	}

	if session.APIKey != handlers.DemoAPIKeySecret || len(session.SeededCalls) != 3 {
		t.Fatalf("unexpected demo session payload: key=%s calls=%d", session.APIKey, len(session.SeededCalls))
	}

	// Fetch Hinglish demo call bundle and verify presigned MinIO URL works
	detailResp := doJSONReq(t, http.MethodGet, ts.URL+"/v1/calls/"+handlers.DemoCallHinglishID.String(), session.APIKey, nil)
	var detail struct {
		AudioURL        string            `json:"audio_url"`
		Segments        []json.RawMessage `json:"segments"`
		Scorecard       map[string]any    `json:"scorecard"`
		CalibratedScore *float64          `json:"calibrated_score"`
	}
	_ = json.NewDecoder(detailResp.Body).Decode(&detail)
	_ = detailResp.Body.Close()
	if detailResp.StatusCode != http.StatusOK || detail.AudioURL == "" || len(detail.Segments) == 0 || detail.Scorecard == nil {
		t.Fatalf("unexpected demo call detail: status=%d audio=%q segs=%d", detailResp.StatusCode, detail.AudioURL, len(detail.Segments))
	}

	audioResp, err := http.Get(detail.AudioURL)
	if err != nil {
		t.Fatalf("fetch presigned audio url: %v", err)
	}
	wavBytes, _ := io.ReadAll(audioResp.Body)
	_ = audioResp.Body.Close()
	if audioResp.StatusCode != http.StatusOK || len(wavBytes) <= 44 || string(wavBytes[:4]) != "RIFF" {
		t.Fatalf("expected valid WAV from MinIO presigned URL, got status=%d len=%d", audioResp.StatusCode, len(wavBytes))
	}

	// Full-text Hinglish search via GET /v1/calls?q=refund
	searchResp := doJSONReq(t, http.MethodGet, ts.URL+"/v1/calls?q=refund", session.APIKey, nil)
	var searchBody struct {
		Items []struct {
			ID uuid.UUID `json:"id"`
		} `json:"items"`
	}
	_ = json.NewDecoder(searchResp.Body).Decode(&searchBody)
	_ = searchResp.Body.Close()
	if searchResp.StatusCode != http.StatusOK || len(searchBody.Items) == 0 {
		t.Fatalf("expected Hinglish FTS search match for 'refund', got status=%d count=%d", searchResp.StatusCode, len(searchBody.Items))
	}

	// Submit human calibration override on sla_disclosure
	ovResp := doJSONReq(t, http.MethodPost, ts.URL+"/v1/calls/"+handlers.DemoCallHinglishID.String()+"/override", session.APIKey, map[string]any{
		"reviewer_name": "Priya Nair",
		"criterion_id":  "sla_disclosure",
		"human_score":   15,
		"note":          "Agent clarified SLA later in call.",
	})
	var ovBody struct {
		CalibratedScore float64 `json:"calibrated_score"`
	}
	_ = json.NewDecoder(ovResp.Body).Decode(&ovBody)
	_ = ovResp.Body.Close()
	if ovResp.StatusCode != http.StatusCreated || ovBody.CalibratedScore <= 78.0 {
		t.Fatalf("expected calibrated score > 78, got status=%d score=%v", ovResp.StatusCode, ovBody.CalibratedScore)
	}

	// Ops: Replay failed webhook -> 202 Accepted
	replayResp := doJSONReq(t, http.MethodPost, ts.URL+"/v1/ops/webhooks/"+handlers.DemoDeliveryFailedID.String()+"/replay", session.APIKey, map[string]any{})
	var replayBody struct {
		DeliveryID uuid.UUID `json:"delivery_id"`
		Attempt    int32     `json:"attempt"`
	}
	_ = json.NewDecoder(replayResp.Body).Decode(&replayBody)
	_ = replayResp.Body.Close()
	if replayResp.StatusCode != http.StatusAccepted || replayBody.Attempt < 2 {
		t.Fatalf("expected 202 webhook replay with attempt >= 2, got status=%d attempt=%d", replayResp.StatusCode, replayBody.Attempt)
	}

	// Ops: Retry DLQ job -> 202 Accepted
	retryResp := doJSONReq(t, http.MethodPost, ts.URL+"/v1/ops/dlq/"+handlers.DemoDLQJobID.String()+"/retry", session.APIKey, map[string]any{})
	var retryBody struct {
		StreamMessageID string `json:"stream_message_id"`
		Status          string `json:"status"`
	}
	_ = json.NewDecoder(retryResp.Body).Decode(&retryBody)
	_ = retryResp.Body.Close()
	if retryResp.StatusCode != http.StatusAccepted || retryBody.StreamMessageID == "" || retryBody.Status != "queued" {
		t.Fatalf("expected 202 DLQ retry, got status=%d body=%+v", retryResp.StatusCode, retryBody)
	}

	// Restore seeded demo rows to clean baseline after test mutations
	ctx := context.Background()
	_, _ = store.Pool().Exec(ctx, "DELETE FROM qa_overrides WHERE tenant_id = $1", handlers.DemoTenantID)
	_, _ = store.Pool().Exec(ctx, "UPDATE calls SET overall_score = 78.0 WHERE id = $1", handlers.DemoCallHinglishID)
	_, _ = store.Pool().Exec(ctx, "UPDATE calls SET status = 'failed' WHERE id = $1", handlers.DemoCallFailedID)
	_, _ = store.Pool().Exec(ctx, "UPDATE dlq_jobs SET resolved_at = NULL WHERE id = $1", handlers.DemoDLQJobID)
	_, _ = store.Pool().Exec(ctx, "DELETE FROM webhook_deliveries WHERE id = $1", replayBody.DeliveryID)
	_ = rdb.XDel(ctx, "chatterbetter:calls:completed", retryBody.StreamMessageID).Err()
}
