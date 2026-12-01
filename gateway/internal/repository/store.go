package repository

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"time"

	"github.com/chatterbetter/chatterbetter/gateway/internal/repository/sqlcgen"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// NewPool configures and verifies a PostgreSQL connection pool.
func NewPool(ctx context.Context, databaseURL string) (*pgxpool.Pool, error) {
	cfg, err := pgxpool.ParseConfig(databaseURL)
	if err != nil {
		return nil, fmt.Errorf("parse database url: %w", err)
	}

	cfg.MaxConns = 25
	cfg.MinConns = 4
	cfg.MaxConnLifetime = 30 * time.Minute
	cfg.MaxConnIdleTime = 5 * time.Minute
	cfg.HealthCheckPeriod = 30 * time.Second

	pool, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		return nil, fmt.Errorf("create pgx pool: %w", err)
	}

	if err := pool.Ping(ctx); err != nil {
		pool.Close()
		return nil, fmt.Errorf("ping postgres: %w", err)
	}

	return pool, nil
}

// Store wraps sqlc-generated queries with pgxpool connection management and
// multi-statement ACID transactions.
type Store struct {
	*sqlcgen.Queries
	pool *pgxpool.Pool
}

// NewStore creates a repository Store backed by pool.
func NewStore(pool *pgxpool.Pool) *Store {
	return &Store{
		Queries: sqlcgen.New(pool),
		pool:    pool,
	}
}

// Pool returns the underlying pgxpool.Pool.
func (s *Store) Pool() *pgxpool.Pool {
	return s.pool
}

// Ping verifies database connectivity for /readyz.
func (s *Store) Ping(ctx context.Context) error {
	return s.pool.Ping(ctx)
}

// Close closes the underlying connection pool.
func (s *Store) Close() {
	s.pool.Close()
}

// WithTx executes fn inside a PostgreSQL transaction, rolling back on error or panic.
func (s *Store) WithTx(ctx context.Context, fn func(q *sqlcgen.Queries) error) error {
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{})
	if err != nil {
		return fmt.Errorf("begin tx: %w", err)
	}

	qtx := s.Queries.WithTx(tx)
	defer func() {
		if p := recover(); p != nil {
			_ = tx.Rollback(ctx)
			panic(p)
		}
	}()

	if err := fn(qtx); err != nil {
		if rbErr := tx.Rollback(ctx); rbErr != nil {
			return fmt.Errorf("%w (rollback failed: %v)", err, rbErr)
		}
		return err
	}

	if err := tx.Commit(ctx); err != nil {
		return fmt.Errorf("commit tx: %w", err)
	}
	return nil
}

// CallCompletedOutboxPayload mirrors CONTRACTS.md chatterbetter:calls:completed.
type CallCompletedOutboxPayload struct {
	EventID          uuid.UUID `json:"event_id"`
	IdempotencyKey   string    `json:"idempotency_key"`
	TenantID         uuid.UUID `json:"tenant_id"`
	CallID           uuid.UUID `json:"call_id"`
	RubricID         uuid.UUID `json:"rubric_id"`
	AudioObjectKey   *string   `json:"audio_object_key"`
	HasPreTranscript bool      `json:"has_pre_transcript"`
	Attempt          int       `json:"attempt"`
}

// CompleteCallParams captures inputs for the transactional outbox commit.
type CompleteCallParams struct {
	CallID           uuid.UUID
	TenantID         uuid.UUID
	RubricID         uuid.UUID
	RubricVersion    int32
	AudioObjectKey   *string
	DurationMs       *int32
	HasPreTranscript bool
}

// CompleteCallWithOutbox atomically transitions a call from ingesting -> queued
// and appends the call.completed event into outbox_events in a single transaction.
func (s *Store) CompleteCallWithOutbox(ctx context.Context, arg CompleteCallParams) (sqlcgen.Call, sqlcgen.OutboxEvent, error) {
	var call sqlcgen.Call
	var event sqlcgen.OutboxEvent

	err := s.WithTx(ctx, func(q *sqlcgen.Queries) error {
		updated, err := q.MarkCallQueued(ctx, sqlcgen.MarkCallQueuedParams{
			ID:             arg.CallID,
			TenantID:       arg.TenantID,
			AudioObjectKey: arg.AudioObjectKey,
			DurationMs:     arg.DurationMs,
		})
		if err != nil {
			return fmt.Errorf("mark call queued: %w", err)
		}
		call = updated

		payloadBytes, err := json.Marshal(CallCompletedOutboxPayload{
			EventID:          uuid.New(),
			IdempotencyKey:   fmt.Sprintf("%s:v%d", arg.CallID.String(), arg.RubricVersion),
			TenantID:         arg.TenantID,
			CallID:           arg.CallID,
			RubricID:         arg.RubricID,
			AudioObjectKey:   updated.AudioObjectKey,
			HasPreTranscript: arg.HasPreTranscript,
			Attempt:          1,
		})
		if err != nil {
			return fmt.Errorf("marshal outbox payload: %w", err)
		}

		inserted, err := q.InsertOutboxEvent(ctx, sqlcgen.InsertOutboxEventParams{
			AggregateID: arg.CallID,
			EventType:   "call.completed",
			Payload:     payloadBytes,
		})
		if err != nil {
			return fmt.Errorf("insert outbox event: %w", err)
		}
		event = inserted
		return nil
	})

	return call, event, err
}

// PublishNewRubricVersion atomically deactivates prior versions for a rubric name
// and inserts an immutable version N+1 row.
func (s *Store) PublishNewRubricVersion(
	ctx context.Context,
	tenantID uuid.UUID,
	name string,
	criteriaJSON []byte,
	isActive bool,
) (sqlcgen.QaRubric, error) {
	var rubric sqlcgen.QaRubric

	err := s.WithTx(ctx, func(q *sqlcgen.Queries) error {
		var nextVersion int32 = 1
		latest, err := q.GetLatestRubricVersionByName(ctx, sqlcgen.GetLatestRubricVersionByNameParams{
			TenantID: tenantID,
			Name:     name,
		})
		if err == nil {
			nextVersion = latest.Version + 1
		} else if !errors.Is(err, pgx.ErrNoRows) {
			return fmt.Errorf("get latest rubric version: %w", err)
		}

		if isActive {
			if err := q.DeactivateRubricVersionsByName(ctx, sqlcgen.DeactivateRubricVersionsByNameParams{
				TenantID: tenantID,
				Name:     name,
			}); err != nil {
				return fmt.Errorf("deactivate prior rubric versions: %w", err)
			}
		}

		created, err := q.CreateRubric(ctx, sqlcgen.CreateRubricParams{
			TenantID:     tenantID,
			Name:         name,
			Version:      nextVersion,
			CriteriaJson: criteriaJSON,
			IsActive:     isActive,
		})
		if err != nil {
			return fmt.Errorf("create rubric version: %w", err)
		}
		rubric = created
		return nil
	})

	return rubric, err
}

// ClaimAndProcessOutbox claims pending outbox rows with FOR UPDATE SKIP LOCKED
// and invokes fn inside the claiming transaction, marking each row published or failed.
func (s *Store) ClaimAndProcessOutbox(
	ctx context.Context,
	limit int32,
	fn func(ctx context.Context, ev sqlcgen.OutboxEvent) error,
) (int, error) {
	processed := 0

	err := s.WithTx(ctx, func(q *sqlcgen.Queries) error {
		events, err := q.ClaimPendingOutboxEvents(ctx, limit)
		if err != nil {
			return fmt.Errorf("claim pending outbox events: %w", err)
		}

		for _, ev := range events {
			if err := fn(ctx, ev); err != nil {
				if _, markErr := q.MarkOutboxEventFailed(ctx, ev.ID); markErr != nil {
					return fmt.Errorf("mark outbox event failed after publish error (%v): %w", err, markErr)
				}
				continue
			}

			if _, err := q.MarkOutboxEventPublished(ctx, ev.ID); err != nil {
				return fmt.Errorf("mark outbox event published: %w", err)
			}
			processed++
		}

		return nil
	})

	return processed, err
}
