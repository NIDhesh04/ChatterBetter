package middleware

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"log/slog"
	"net/http"

	"github.com/google/uuid"
)

type ctxKey string

const (
	ctxKeyRequestID ctxKey = "request_id"
	ctxKeyTenant    ctxKey = "tenant"
	ctxKeyLogger    ctxKey = "logger"
)

// TenantContext carries the authenticated tenant metadata injected by APIKeyAuth.
type TenantContext struct {
	APIKeyID     uuid.UUID `json:"api_key_id"`
	TenantID     uuid.UUID `json:"tenant_id"`
	TenantName   string    `json:"tenant_name"`
	PlanTier     string    `json:"plan_tier"`
	RateLimitRPM int32     `json:"rate_limit_rpm"`
}

// WithRequestID stores requestID in ctx.
func WithRequestID(ctx context.Context, requestID string) context.Context {
	return context.WithValue(ctx, ctxKeyRequestID, requestID)
}

// RequestID extracts the propagated request ID from ctx.
func RequestID(ctx context.Context) string {
	if v, ok := ctx.Value(ctxKeyRequestID).(string); ok && v != "" {
		return v
	}
	return ""
}

// WithTenant stores tenant context in ctx.
func WithTenant(ctx context.Context, tc TenantContext) context.Context {
	return context.WithValue(ctx, ctxKeyTenant, tc)
}

// Tenant extracts the authenticated TenantContext from ctx.
func Tenant(ctx context.Context) (TenantContext, bool) {
	tc, ok := ctx.Value(ctxKeyTenant).(TenantContext)
	return tc, ok
}

// WithLogger stores an enriched slog.Logger in ctx.
func WithLogger(ctx context.Context, logger *slog.Logger) context.Context {
	return context.WithValue(ctx, ctxKeyLogger, logger)
}

// Logger extracts the request-scoped slog.Logger from ctx.
func Logger(ctx context.Context) *slog.Logger {
	if l, ok := ctx.Value(ctxKeyLogger).(*slog.Logger); ok && l != nil {
		return l
	}
	return slog.Default()
}

// HashAPIKey computes the lowercase hex SHA-256 digest of a plaintext API key.
func HashAPIKey(secret string) string {
	sum := sha256.Sum256([]byte(secret))
	return hex.EncodeToString(sum[:])
}

// MaskWebhookSecret masks a signing secret while preserving its prefix and last 4 chars.
func MaskWebhookSecret(secret string) string {
	if len(secret) <= 4 {
		return "cb_sig_****"
	}
	return "cb_sig_****" + secret[len(secret)-4:]
}

// ErrorBody matches CONTRACTS.md Section 1.2 uniform error envelope.
type ErrorBody struct {
	Error ErrorDetail `json:"error"`
}

// ErrorDetail holds canonical error code, message, and request_id.
type ErrorDetail struct {
	Code      string `json:"code"`
	Message   string `json:"message"`
	RequestID string `json:"request_id"`
}

// WriteJSON writes a JSON response with status code.
func WriteJSON(w http.ResponseWriter, status int, payload any) {
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(payload)
}

// WriteError writes the uniform CONTRACTS.md error envelope.
func WriteError(w http.ResponseWriter, r *http.Request, status int, code, message string) {
	reqID := RequestID(r.Context())
	if reqID == "" {
		reqID = w.Header().Get("X-Request-Id")
	}
	if reqID == "" {
		reqID = uuid.NewString()
	}
	w.Header().Set("X-Request-Id", reqID)
	WriteJSON(w, status, ErrorBody{
		Error: ErrorDetail{
			Code:      code,
			Message:   message,
			RequestID: reqID,
		},
	})
}
