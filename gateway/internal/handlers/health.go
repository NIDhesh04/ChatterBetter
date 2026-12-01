package handlers

import (
	"context"
	"net/http"
	"time"

	"github.com/chatterbetter/chatterbetter/gateway/internal/middleware"
)

func (s *Server) handleHealthz(w http.ResponseWriter, _ *http.Request) {
	middleware.WriteJSON(w, http.StatusOK, map[string]string{
		"status":  "ok",
		"service": "gateway",
	})
}

func (s *Server) handleReadyz(w http.ResponseWriter, r *http.Request) {
	ctx, cancel := context.WithTimeout(r.Context(), 2*time.Second)
	defer cancel()

	pgStatus := "ok"
	redisStatus := "ok"
	ready := true

	if err := s.store.Ping(ctx); err != nil {
		pgStatus = "unavailable"
		ready = false
	}
	if s.rdb == nil {
		redisStatus = "unavailable"
		ready = false
	} else if err := s.rdb.Ping(ctx).Err(); err != nil {
		redisStatus = "unavailable"
		ready = false
	}

	if !ready {
		middleware.WriteError(w, r, http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "gateway dependencies not ready")
		return
	}

	middleware.WriteJSON(w, http.StatusOK, map[string]string{
		"status":   "ready",
		"postgres": pgStatus,
		"redis":    redisStatus,
	})
}
