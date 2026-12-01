package outbox

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"time"

	"github.com/chatterbetter/chatterbetter/gateway/internal/metrics"
	"github.com/chatterbetter/chatterbetter/gateway/internal/repository"
	"github.com/chatterbetter/chatterbetter/gateway/internal/repository/sqlcgen"
	"github.com/redis/go-redis/v9"
)

const (
	StreamCallsCompleted   = "chatterbetter:calls:completed"
	StreamWebhooksOutbound = "chatterbetter:webhooks:outbound"
	StreamCallsDLQ         = "chatterbetter:calls:dlq"
)

// PublishStreamEvent publishes an event to a Redis Stream using the canonical 3-field
// XADD entry layout frozen in CONTRACTS.md Section 3.
func PublishStreamEvent(
	ctx context.Context,
	rdb *redis.Client,
	stream string,
	eventID string,
	eventType string,
	payload []byte,
) (string, error) {
	if rdb == nil {
		return "", fmt.Errorf("redis client is nil")
	}
	msgID, err := rdb.XAdd(ctx, &redis.XAddArgs{
		Stream: stream,
		Values: map[string]any{
			"event_id":   eventID,
			"event_type": eventType,
			"payload":    string(payload),
		},
	}).Result()
	if err != nil {
		return "", fmt.Errorf("xadd %s: %w", stream, err)
	}
	return msgID, nil
}

// Relay polls PostgreSQL outbox_events every pollInterval using FOR UPDATE SKIP LOCKED
// and publishes pending events to Redis Streams.
type Relay struct {
	store        *repository.Store
	rdb          *redis.Client
	logger       *slog.Logger
	metrics      *metrics.Metrics
	pollInterval time.Duration
	batchSize    int32
}

// NewRelay constructs a background Transactional Outbox Relay.
func NewRelay(
	store *repository.Store,
	rdb *redis.Client,
	logger *slog.Logger,
	m *metrics.Metrics,
	pollInterval time.Duration,
) *Relay {
	if pollInterval <= 0 {
		pollInterval = 250 * time.Millisecond
	}
	if logger == nil {
		logger = slog.Default()
	}
	return &Relay{
		store:        store,
		rdb:          rdb,
		logger:       logger,
		metrics:      m,
		pollInterval: pollInterval,
		batchSize:    50,
	}
}

// Run polls outbox_events on a ticker until ctx is cancelled.
func (r *Relay) Run(ctx context.Context) {
	ticker := time.NewTicker(r.pollInterval)
	defer ticker.Stop()

	for {
		if _, err := r.PollOnce(ctx); err != nil && ctx.Err() == nil {
			r.logger.Error("outbox_poll_failed", slog.String("error", err.Error()))
		}

		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}

// PollOnce claims pending outbox rows, publishes them to Redis Streams, and updates
// the chatterbetter_outbox_lag_seconds Prometheus gauge.
func (r *Relay) PollOnce(ctx context.Context) (int, error) {
	if r.metrics != nil {
		if lag, err := r.store.GetOldestPendingOutboxAgeSeconds(ctx); err == nil {
			r.metrics.OutboxLagSeconds.Set(lag)
		}
	}

	processed, err := r.store.ClaimAndProcessOutbox(ctx, r.batchSize, func(ctx context.Context, ev sqlcgen.OutboxEvent) error {
		stream := StreamCallsCompleted
		switch ev.EventType {
		case "call.completed":
			stream = StreamCallsCompleted
		case "webhook.outbound":
			stream = StreamWebhooksOutbound
		default:
			return fmt.Errorf("unknown outbox event_type: %s", ev.EventType)
		}

		eventID := extractEventID(ev.Payload, ev.ID.String())
		if _, pubErr := PublishStreamEvent(ctx, r.rdb, stream, eventID, ev.EventType, ev.Payload); pubErr != nil {
			return pubErr
		}
		return nil
	})
	if err != nil {
		return 0, err
	}

	if processed > 0 {
		r.logger.Info("outbox_events_published", slog.Int("count", processed))
	}
	return processed, nil
}

func extractEventID(payload []byte, fallback string) string {
	var envelope struct {
		EventID string `json:"event_id"`
	}
	if err := json.Unmarshal(payload, &envelope); err == nil && envelope.EventID != "" {
		return envelope.EventID
	}
	return fallback
}
