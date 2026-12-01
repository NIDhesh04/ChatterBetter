package middleware

import (
	"bufio"
	"fmt"
	"log/slog"
	"net"
	"net/http"
	"strings"
	"time"

	"github.com/google/uuid"
)

type statusRecorder struct {
	http.ResponseWriter
	status int
}

func (sr *statusRecorder) WriteHeader(code int) {
	sr.status = code
	sr.ResponseWriter.WriteHeader(code)
}

// Hijack preserves WebSocket upgrade compatibility through logging middleware.
func (sr *statusRecorder) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	h, ok := sr.ResponseWriter.(http.Hijacker)
	if !ok {
		return nil, nil, fmt.Errorf("underlying ResponseWriter does not implement http.Hijacker")
	}
	return h.Hijack()
}

// Flush preserves streaming compatibility.
func (sr *statusRecorder) Flush() {
	if f, ok := sr.ResponseWriter.(http.Flusher); ok {
		f.Flush()
	}
}

// RequestIDAndLogging assigns/propagates X-Request-Id, enriches slog.Logger,
// and emits structured JSON access logs on completion.
func RequestIDAndLogging(baseLogger *slog.Logger) func(http.Handler) http.Handler {
	if baseLogger == nil {
		baseLogger = slog.Default()
	}
	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			start := time.Now()
			reqID := strings.TrimSpace(r.Header.Get("X-Request-Id"))
			if reqID == "" {
				reqID = uuid.NewString()
			}
			w.Header().Set("X-Request-Id", reqID)

			logger := baseLogger.With(slog.String("request_id", reqID))
			ctx := WithRequestID(r.Context(), reqID)
			ctx = WithLogger(ctx, logger)

			rec := &statusRecorder{ResponseWriter: w, status: http.StatusOK}
			next.ServeHTTP(rec, r.WithContext(ctx))

			// Skip noisy access log lines for high-frequency /healthz probes unless non-2xx.
			if r.URL.Path == "/healthz" && rec.status < 400 {
				return
			}

			attrs := []any{
				slog.String("request_id", reqID),
				slog.String("method", r.Method),
				slog.String("path", r.URL.Path),
				slog.Int("status", rec.status),
				slog.Int64("latency_ms", time.Since(start).Milliseconds()),
			}
			if tc, ok := Tenant(ctx); ok {
				attrs = append(attrs, slog.String("tenant_id", tc.TenantID.String()))
			}
			baseLogger.Info("http_request", attrs...)
		})
	}
}

// CORS configures browser headers for the React console (web/), supporting "*",
// a single origin, or a comma-separated allowlist of origins.
func CORS(allowedOrigin string) func(http.Handler) http.Handler {
	var origins []string
	allowAll := false
	for _, part := range strings.Split(allowedOrigin, ",") {
		trimmed := strings.TrimRight(strings.TrimSpace(part), "/")
		if trimmed == "" {
			continue
		}
		if trimmed == "*" {
			allowAll = true
			break
		}
		origins = append(origins, trimmed)
	}
	if len(origins) == 0 && !allowAll {
		allowAll = true
	}

	return func(next http.Handler) http.Handler {
		return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if allowAll {
				w.Header().Set("Access-Control-Allow-Origin", "*")
			} else if len(origins) == 1 {
				w.Header().Set("Access-Control-Allow-Origin", origins[0])
				w.Header().Add("Vary", "Origin")
			} else {
				reqOrigin := strings.TrimRight(strings.TrimSpace(r.Header.Get("Origin")), "/")
				for _, allowed := range origins {
					if reqOrigin == allowed {
						w.Header().Set("Access-Control-Allow-Origin", allowed)
						break
					}
				}
				w.Header().Add("Vary", "Origin")
			}

			w.Header().Set("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE, OPTIONS")
			w.Header().Set("Access-Control-Allow-Headers", "Authorization, Content-Type, X-Request-Id")
			w.Header().Set("Access-Control-Expose-Headers", "X-Request-Id, X-RateLimit-Limit, X-RateLimit-Remaining, X-RateLimit-Reset, Retry-After")

			if r.Method == http.MethodOptions {
				w.WriteHeader(http.StatusNoContent)
				return
			}
			next.ServeHTTP(w, r)
		})
	}
}
