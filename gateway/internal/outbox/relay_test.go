package outbox_test

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"os"
	"testing"
	"time"

	"github.com/chatterbetter/chatterbetter/gateway/internal/metrics"
	"github.com/chatterbetter/chatterbetter/gateway/internal/outbox"
	"github.com/chatterbetter/chatterbetter/gateway/internal/repository"
	"github.com/chatterbetter/chatterbetter/gateway/internal/repository/sqlcgen"
	"github.com/google/uuid"
	"github.com/redis/go-redis/v9"
)

func TestTransactionalOutboxRelayToRedisStream(t *testing.T) {
	ctx := context.Background()

	dbURL := os.Getenv("TEST_DATABASE_URL")
	if dbURL == "" {
		dbURL = "postgres://chatterbetter:chatterbetter_dev_pw@postgres:5432/chatterbetter?sslmode=disable"
	}
	redisURL := os.Getenv("TEST_REDIS_URL")
	if redisURL == "" {
		redisURL = "redis://redis:6379/0"
	}

	pool, err := repository.NewPool(ctx, dbURL)
	if err != nil {
		t.Fatalf("connect postgres: %v", err)
	}
	defer pool.Close()
	store := repository.NewStore(pool)

	redisOpts, err := redis.ParseURL(redisURL)
	if err != nil {
		t.Fatalf("parse redis url: %v", err)
	}
	rdb := redis.NewClient(redisOpts)
	defer func() { _ = rdb.Close() }()

	tenant, err := store.CreateTenant(ctx, sqlcgen.CreateTenantParams{
		Name:         "outbox-test-" + uuid.NewString(),
		PlanTier:     "starter",
		RateLimitRpm: 120,
	})
	if err != nil {
		t.Fatalf("create tenant: %v", err)
	}
	defer func() {
		_, _ = pool.Exec(context.Background(), "DELETE FROM tenants WHERE id = $1", tenant.ID)
	}()

	criteria, _ := json.Marshal([]map[string]any{
		{"criterion_id": "c1", "label": "Greeting", "description": "Greeted", "weight": 100, "mandatory_compliance": false},
	})
	rubric, err := store.CreateRubric(ctx, sqlcgen.CreateRubricParams{
		TenantID:     tenant.ID,
		Name:         "Outbox Rubric",
		Version:      1,
		CriteriaJson: criteria,
		IsActive:     true,
	})
	if err != nil {
		t.Fatalf("create rubric: %v", err)
	}

	call, err := store.CreateCall(ctx, sqlcgen.CreateCallParams{
		TenantID:  tenant.ID,
		AgentName: "Outbox Agent",
		Language:  "hi-en",
	})
	if err != nil {
		t.Fatalf("create call: %v", err)
	}

	objKey := "tenants/" + tenant.ID.String() + "/calls/" + call.ID.String() + ".wav"
	dur := int32(15000)
	_, ev, err := store.CompleteCallWithOutbox(ctx, repository.CompleteCallParams{
		CallID:           call.ID,
		TenantID:         tenant.ID,
		RubricID:         rubric.ID,
		RubricVersion:    rubric.Version,
		AudioObjectKey:   &objKey,
		DurationMs:       &dur,
		HasPreTranscript: false,
	})
	if err != nil {
		t.Fatalf("CompleteCallWithOutbox: %v", err)
	}
	defer func() {
		_, _ = pool.Exec(context.Background(), "DELETE FROM outbox_events WHERE id = $1", ev.ID)
	}()

	m := metrics.NewMetrics()
	relay := outbox.NewRelay(store, rdb, slog.New(slog.NewTextHandler(io.Discard, nil)), m, 250*time.Millisecond)

	processed, err := relay.PollOnce(ctx)
	if err != nil {
		t.Fatalf("PollOnce: %v", err)
	}
	if processed < 1 {
		t.Fatalf("expected >= 1 processed outbox event, got %d", processed)
	}

	var status string
	if err := pool.QueryRow(ctx, "SELECT status FROM outbox_events WHERE id = $1", ev.ID).Scan(&status); err != nil {
		t.Fatalf("query outbox status: %v", err)
	}
	if status != "published" {
		t.Fatalf("expected outbox status=published, got %s", status)
	}

	msgs, err := rdb.XRevRangeN(ctx, outbox.StreamCallsCompleted, "+", "-", 20).Result()
	if err != nil {
		t.Fatalf("xrevrange stream: %v", err)
	}
	found := false
	for _, msg := range msgs {
		rawPayload, ok := msg.Values["payload"].(string)
		if !ok {
			continue
		}
		var parsed repository.CallCompletedOutboxPayload
		if err := json.Unmarshal([]byte(rawPayload), &parsed); err != nil {
			continue
		}
		if parsed.CallID == call.ID {
			found = true
			if parsed.IdempotencyKey != call.ID.String()+":v1" || parsed.TenantID != tenant.ID || parsed.Attempt != 1 {
				t.Fatalf("unexpected stream payload: %+v", parsed)
			}
			_ = rdb.XDel(ctx, outbox.StreamCallsCompleted, msg.ID).Err()
			break
		}
	}
	if !found {
		t.Fatalf("did not find published call.completed message for call %s in %s", call.ID, outbox.StreamCallsCompleted)
	}
}
