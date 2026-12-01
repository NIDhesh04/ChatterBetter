package handlers

import (
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"net/http"

	"github.com/chatterbetter/chatterbetter/gateway/internal/config"
	"github.com/chatterbetter/chatterbetter/gateway/internal/metrics"
	"github.com/chatterbetter/chatterbetter/gateway/internal/middleware"
	"github.com/chatterbetter/chatterbetter/gateway/internal/repository"
	"github.com/chatterbetter/chatterbetter/gateway/internal/storage"
	"github.com/chatterbetter/chatterbetter/gateway/internal/ws"
	"github.com/redis/go-redis/v9"
)

const maxJSONBodyBytes = 1 << 20 // 1 MiB per CONTRACTS.md Section 1.2

// Server wires HTTP routes, middleware, WebSocket hub, and backing dependencies.
type Server struct {
	cfg     config.Config
	store   *repository.Store
	rdb     *redis.Client
	storage storage.ObjectStorage
	tokens  *middleware.StreamTokenManager
	limiter *middleware.RateLimiter
	metrics *metrics.Metrics
	wsHub   *ws.Hub
	logger  *slog.Logger
}

// NewServer constructs the HTTP router for the Go ingestion gateway.
func NewServer(
	cfg config.Config,
	store *repository.Store,
	rdb *redis.Client,
	objStorage storage.ObjectStorage,
	tokens *middleware.StreamTokenManager,
	limiter *middleware.RateLimiter,
	m *metrics.Metrics,
	wsHub *ws.Hub,
	logger *slog.Logger,
) *Server {
	if logger == nil {
		logger = slog.Default()
	}
	return &Server{
		cfg:     cfg,
		store:   store,
		rdb:     rdb,
		storage: objStorage,
		tokens:  tokens,
		limiter: limiter,
		metrics: m,
		wsHub:   wsHub,
		logger:  logger,
	}
}

// Handler builds the full http.Handler chain with CORS, request IDs, and JSON logging.
func (s *Server) Handler() http.Handler {
	mux := http.NewServeMux()

	// Unauthenticated operational & demo bootstrap routes
	mux.HandleFunc("GET /healthz", s.handleHealthz)
	mux.HandleFunc("GET /readyz", s.handleReadyz)
	if s.metrics != nil {
		mux.Handle("GET /metrics", s.metrics.Handler())
	}
	mux.HandleFunc("POST /v1/demo/session", s.handleDemoSession)

	// WebSocket route authenticates via ?token= or Authorization header inside ServeWS.
	if s.wsHub != nil {
		mux.HandleFunc("GET /v1/calls/{id}/stream", s.wsHub.ServeWS)
	}

	// Authenticated + rate-limited API route groups
	auth := middleware.APIKeyAuth(s.store, s.rdb)
	withGroup := func(group string, h http.HandlerFunc) http.Handler {
		rl := middleware.RateLimitMiddleware(s.limiter, group, s.metrics)
		return auth(rl(h))
	}

	mux.Handle("POST /v1/calls", withGroup("calls_write", s.handleCreateCall))
	mux.Handle("GET /v1/calls", withGroup("calls_read", s.handleListCalls))
	mux.Handle("GET /v1/calls/{id}", withGroup("calls_read", s.handleGetCall))
	mux.Handle("POST /v1/calls/{id}/override", withGroup("calls_write", s.handleCreateOverride))

	mux.Handle("GET /v1/rubrics", withGroup("rubrics_read", s.handleListRubrics))
	mux.Handle("POST /v1/rubrics", withGroup("rubrics_write", s.handleCreateRubric))
	mux.Handle("PUT /v1/rubrics/{id}", withGroup("rubrics_write", s.handleUpdateRubric))
	mux.Handle("PUT /v1/rubrics", withGroup("rubrics_write", s.handleUpdateRubric))

	mux.Handle("GET /v1/ops/api-keys", withGroup("ops", s.handleListAPIKeys))
	mux.Handle("POST /v1/ops/api-keys", withGroup("ops", s.handleCreateAPIKey))
	mux.Handle("DELETE /v1/ops/api-keys/{id}", withGroup("ops", s.handleRevokeAPIKey))

	mux.Handle("GET /v1/ops/webhook-endpoints", withGroup("ops", s.handleListWebhookEndpoints))
	mux.Handle("POST /v1/ops/webhook-endpoints", withGroup("ops", s.handleCreateWebhookEndpoint))
	mux.Handle("DELETE /v1/ops/webhook-endpoints/{id}", withGroup("ops", s.handleDeleteWebhookEndpoint))

	mux.Handle("GET /v1/ops/webhooks", withGroup("ops", s.handleListWebhookDeliveries))
	mux.Handle("POST /v1/ops/webhooks/{id}/replay", withGroup("ops", s.handleReplayWebhook))

	mux.Handle("GET /v1/ops/dlq", withGroup("ops", s.handleListDLQJobs))
	mux.Handle("POST /v1/ops/dlq/{id}/retry", withGroup("ops", s.handleRetryDLQJob))

	var root http.Handler = mux
	root = middleware.RequestIDAndLogging(s.logger)(root)
	root = middleware.CORS(s.cfg.CORSAllowedOrigin)(root)
	return root
}

func decodeJSON(w http.ResponseWriter, r *http.Request, dst any, allowEmpty bool) bool {
	r.Body = http.MaxBytesReader(w, r.Body, maxJSONBodyBytes)
	dec := json.NewDecoder(r.Body)
	dec.DisallowUnknownFields()

	err := dec.Decode(dst)
	if err != nil {
		if allowEmpty && errors.Is(err, io.EOF) {
			return true
		}
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			middleware.WriteError(w, r, http.StatusRequestEntityTooLarge, "PAYLOAD_TOO_LARGE", "request body exceeds 1 MiB limit")
			return false
		}
		middleware.WriteError(w, r, http.StatusBadRequest, "VALIDATION_ERROR", "invalid JSON request body: "+err.Error())
		return false
	}
	return true
}
