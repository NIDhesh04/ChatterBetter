package handlers

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/chatterbetter/chatterbetter/gateway/internal/middleware"
	"github.com/chatterbetter/chatterbetter/gateway/internal/outbox"
	"github.com/chatterbetter/chatterbetter/gateway/internal/repository"
	"github.com/chatterbetter/chatterbetter/gateway/internal/repository/sqlcgen"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

type createAPIKeyRequest struct {
	Name string `json:"name"`
}

func (s *Server) handleListAPIKeys(w http.ResponseWriter, r *http.Request) {
	tc, _ := middleware.Tenant(r.Context())

	rows, err := s.store.ListAPIKeysByTenant(r.Context(), tc.TenantID)
	if err != nil {
		middleware.WriteError(w, r, http.StatusInternalServerError, "INTERNAL_ERROR", "failed to list api keys")
		return
	}

	items := make([]map[string]any, 0, len(rows))
	for _, row := range rows {
		items = append(items, map[string]any{
			"id":         row.ID,
			"name":       row.Name,
			"key_prefix": row.KeyPrefix,
			"revoked_at": row.RevokedAt,
			"created_at": row.CreatedAt,
		})
	}

	rlStatus := map[string]any{
		"limit_rpm":     tc.RateLimitRPM,
		"remaining_rpm": tc.RateLimitRPM,
		"reset_at":      time.Now().UTC().Add(time.Minute),
	}
	if s.limiter != nil {
		if peek, pErr := s.limiter.Peek(r.Context(), tc.TenantID, "calls_write", tc.RateLimitRPM); pErr == nil {
			rlStatus["remaining_rpm"] = peek.Remaining
			rlStatus["reset_at"] = time.Unix(peek.ResetUnix, 0).UTC()
		}
	}

	middleware.WriteJSON(w, http.StatusOK, map[string]any{
		"items":      items,
		"rate_limit": rlStatus,
	})
}

func (s *Server) handleCreateAPIKey(w http.ResponseWriter, r *http.Request) {
	tc, _ := middleware.Tenant(r.Context())

	var req createAPIKeyRequest
	if !decodeJSON(w, r, &req, false) {
		return
	}
	name := strings.TrimSpace(req.Name)
	if name == "" {
		middleware.WriteError(w, r, http.StatusBadRequest, "VALIDATION_ERROR", "api key name is required")
		return
	}

	rawHex, err := randomHex(20)
	if err != nil {
		middleware.WriteError(w, r, http.StatusInternalServerError, "INTERNAL_ERROR", "failed to generate api key")
		return
	}
	secret := "cb_live_" + rawHex
	prefix := secret[:12]
	hash := middleware.HashAPIKey(secret)

	row, err := s.store.CreateAPIKey(r.Context(), sqlcgen.CreateAPIKeyParams{
		TenantID:  tc.TenantID,
		Name:      name,
		KeyPrefix: prefix,
		KeyHash:   hash,
	})
	if err != nil {
		middleware.WriteError(w, r, http.StatusInternalServerError, "INTERNAL_ERROR", "failed to persist api key")
		return
	}

	middleware.WriteJSON(w, http.StatusCreated, map[string]any{
		"id":         row.ID,
		"name":       row.Name,
		"key_prefix": row.KeyPrefix,
		"secret":     secret,
		"revoked_at": row.RevokedAt,
		"created_at": row.CreatedAt,
	})
}

func (s *Server) handleRevokeAPIKey(w http.ResponseWriter, r *http.Request) {
	tc, _ := middleware.Tenant(r.Context())

	keyID, err := uuid.Parse(r.PathValue("id"))
	if err != nil {
		middleware.WriteError(w, r, http.StatusBadRequest, "VALIDATION_ERROR", "invalid api key id")
		return
	}

	_, err = s.store.RevokeAPIKey(r.Context(), sqlcgen.RevokeAPIKeyParams{
		ID:       keyID,
		TenantID: tc.TenantID,
	})
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			middleware.WriteError(w, r, http.StatusNotFound, "NOT_FOUND", "api key not found or already revoked")
			return
		}
		middleware.WriteError(w, r, http.StatusInternalServerError, "INTERNAL_ERROR", "failed to revoke api key")
		return
	}

	middleware.MarkKeyRevoked(r.Context(), s.rdb, keyID)
	w.WriteHeader(http.StatusNoContent)
}

type createWebhookEndpointRequest struct {
	URL      string `json:"url"`
	IsActive *bool  `json:"is_active,omitempty"`
}

func (s *Server) handleListWebhookEndpoints(w http.ResponseWriter, r *http.Request) {
	tc, _ := middleware.Tenant(r.Context())

	rows, err := s.store.ListWebhookEndpointsByTenant(r.Context(), tc.TenantID)
	if err != nil {
		middleware.WriteError(w, r, http.StatusInternalServerError, "INTERNAL_ERROR", "failed to list webhook endpoints")
		return
	}

	items := make([]map[string]any, 0, len(rows))
	for _, row := range rows {
		items = append(items, map[string]any{
			"id":                    row.ID,
			"url":                   row.Url,
			"signing_secret_masked": middleware.MaskWebhookSecret(row.SigningSecret),
			"is_active":             row.IsActive,
			"created_at":            row.CreatedAt,
		})
	}

	middleware.WriteJSON(w, http.StatusOK, map[string]any{
		"items": items,
	})
}

func (s *Server) handleCreateWebhookEndpoint(w http.ResponseWriter, r *http.Request) {
	tc, _ := middleware.Tenant(r.Context())

	var req createWebhookEndpointRequest
	if !decodeJSON(w, r, &req, false) {
		return
	}
	targetURL := strings.TrimSpace(req.URL)
	if !strings.HasPrefix(targetURL, "http://") && !strings.HasPrefix(targetURL, "https://") {
		middleware.WriteError(w, r, http.StatusBadRequest, "VALIDATION_ERROR", "url must start with http:// or https://")
		return
	}

	secretHex, err := randomHex(18)
	if err != nil {
		middleware.WriteError(w, r, http.StatusInternalServerError, "INTERNAL_ERROR", "failed to generate signing secret")
		return
	}
	signingSecret := "cb_sig_" + secretHex
	isActive := true
	if req.IsActive != nil {
		isActive = *req.IsActive
	}

	row, err := s.store.CreateWebhookEndpoint(r.Context(), sqlcgen.CreateWebhookEndpointParams{
		TenantID:      tc.TenantID,
		Url:           targetURL,
		SigningSecret: signingSecret,
		IsActive:      isActive,
	})
	if err != nil {
		middleware.WriteError(w, r, http.StatusInternalServerError, "INTERNAL_ERROR", "failed to create webhook endpoint")
		return
	}

	middleware.WriteJSON(w, http.StatusCreated, map[string]any{
		"id":                    row.ID,
		"url":                   row.Url,
		"signing_secret":        signingSecret,
		"signing_secret_masked": middleware.MaskWebhookSecret(signingSecret),
		"is_active":             row.IsActive,
		"created_at":            row.CreatedAt,
	})
}

func (s *Server) handleDeleteWebhookEndpoint(w http.ResponseWriter, r *http.Request) {
	tc, _ := middleware.Tenant(r.Context())

	endpointID, err := uuid.Parse(r.PathValue("id"))
	if err != nil {
		middleware.WriteError(w, r, http.StatusBadRequest, "VALIDATION_ERROR", "invalid webhook endpoint id")
		return
	}

	affected, err := s.store.DeleteWebhookEndpoint(r.Context(), sqlcgen.DeleteWebhookEndpointParams{
		ID:       endpointID,
		TenantID: tc.TenantID,
	})
	if err != nil {
		middleware.WriteError(w, r, http.StatusInternalServerError, "INTERNAL_ERROR", "failed to delete webhook endpoint")
		return
	}
	if affected == 0 {
		middleware.WriteError(w, r, http.StatusNotFound, "NOT_FOUND", "webhook endpoint not found")
		return
	}

	w.WriteHeader(http.StatusNoContent)
}

func (s *Server) handleListWebhookDeliveries(w http.ResponseWriter, r *http.Request) {
	tc, _ := middleware.Tenant(r.Context())
	q := r.URL.Query()

	limit := int32(20)
	if raw := strings.TrimSpace(q.Get("limit")); raw != "" {
		v, err := strconv.Atoi(raw)
		if err != nil || v < 1 || v > 100 {
			middleware.WriteError(w, r, http.StatusBadRequest, "VALIDATION_ERROR", "limit must be between 1 and 100")
			return
		}
		limit = int32(v)
	}

	params := sqlcgen.ListWebhookDeliveriesKeysetParams{
		TenantID:  tc.TenantID,
		PageLimit: limit + 1,
	}
	if raw := strings.TrimSpace(q.Get("cursor")); raw != "" {
		ts, id, err := repository.DecodeCursor(raw)
		if err != nil {
			middleware.WriteError(w, r, http.StatusBadRequest, "VALIDATION_ERROR", "invalid cursor")
			return
		}
		params.CursorCreatedAt = &ts
		params.CursorID = &id
	}
	if v := strings.TrimSpace(q.Get("status")); v != "" {
		switch v {
		case "pending", "delivered", "failed", "timeout":
			params.Status = &v
		default:
			middleware.WriteError(w, r, http.StatusBadRequest, "VALIDATION_ERROR", "invalid status filter")
			return
		}
	}
	if v := strings.TrimSpace(q.Get("call_id")); v != "" {
		cid, err := uuid.Parse(v)
		if err != nil {
			middleware.WriteError(w, r, http.StatusBadRequest, "VALIDATION_ERROR", "invalid call_id filter")
			return
		}
		params.CallID = &cid
	}

	rows, err := s.store.ListWebhookDeliveriesKeyset(r.Context(), params)
	if err != nil {
		middleware.WriteError(w, r, http.StatusInternalServerError, "INTERNAL_ERROR", "failed to list webhook deliveries")
		return
	}

	hasMore := false
	if len(rows) > int(limit) {
		hasMore = true
		rows = rows[:limit]
	}

	items := make([]map[string]any, 0, len(rows))
	for _, row := range rows {
		items = append(items, map[string]any{
			"id":             row.ID,
			"endpoint_id":    row.EndpointID,
			"endpoint_url":   row.EndpointUrl,
			"call_id":        row.CallID,
			"event_type":     row.EventType,
			"status":         row.Status,
			"http_status":    row.HttpStatus,
			"latency_ms":     row.LatencyMs,
			"attempt":        row.Attempt,
			"signed_headers": buildSignedHeaders(row.ID, row.EventType, row.EndpointSigningSecret, row.Payload, row.CreatedAt),
			"payload":        json.RawMessage(row.Payload),
			"created_at":     row.CreatedAt,
		})
	}

	var nextCursor *string
	if hasMore && len(rows) > 0 {
		last := rows[len(rows)-1]
		c := repository.EncodeCursor(last.CreatedAt, last.ID)
		nextCursor = &c
	}

	middleware.WriteJSON(w, http.StatusOK, map[string]any{
		"items":       items,
		"next_cursor": nextCursor,
		"has_more":    hasMore,
	})
}

func (s *Server) handleReplayWebhook(w http.ResponseWriter, r *http.Request) {
	tc, _ := middleware.Tenant(r.Context())

	deliveryID, err := uuid.Parse(r.PathValue("id"))
	if err != nil {
		middleware.WriteError(w, r, http.StatusBadRequest, "VALIDATION_ERROR", "invalid webhook delivery id")
		return
	}

	orig, err := s.store.GetWebhookDeliveryByID(r.Context(), sqlcgen.GetWebhookDeliveryByIDParams{
		ID:       deliveryID,
		TenantID: tc.TenantID,
	})
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			middleware.WriteError(w, r, http.StatusNotFound, "NOT_FOUND", "webhook delivery not found")
			return
		}
		middleware.WriteError(w, r, http.StatusInternalServerError, "INTERNAL_ERROR", "failed to load webhook delivery")
		return
	}

	nextAttempt := orig.Attempt + 1
	replayed, err := s.store.CreateWebhookDelivery(r.Context(), sqlcgen.CreateWebhookDeliveryParams{
		TenantID:   tc.TenantID,
		EndpointID: orig.EndpointID,
		CallID:     orig.CallID,
		EventType:  orig.EventType,
		Payload:    orig.Payload,
		Attempt:    nextAttempt,
	})
	if err != nil {
		middleware.WriteError(w, r, http.StatusInternalServerError, "INTERNAL_ERROR", "failed to create replay delivery")
		return
	}

	eventID := uuid.New()
	streamPayload, err := json.Marshal(map[string]any{
		"event_id":    eventID,
		"delivery_id": replayed.ID,
		"tenant_id":   tc.TenantID,
		"endpoint_id": replayed.EndpointID,
		"call_id":     replayed.CallID,
		"event_type":  replayed.EventType,
		"attempt":     replayed.Attempt,
		"body":        json.RawMessage(replayed.Payload),
	})
	if err != nil {
		middleware.WriteError(w, r, http.StatusInternalServerError, "INTERNAL_ERROR", "failed to encode webhook stream payload")
		return
	}

	if _, pubErr := outbox.PublishStreamEvent(
		r.Context(),
		s.rdb,
		outbox.StreamWebhooksOutbound,
		eventID.String(),
		"webhook.outbound",
		streamPayload,
	); pubErr != nil {
		middleware.WriteError(w, r, http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "failed to enqueue webhook replay")
		return
	}

	middleware.WriteJSON(w, http.StatusAccepted, map[string]any{
		"delivery_id":      replayed.ID,
		"replayed_from_id": orig.ID,
		"status":           replayed.Status,
		"attempt":          replayed.Attempt,
		"queued_at":        replayed.CreatedAt,
	})
}

func (s *Server) handleListDLQJobs(w http.ResponseWriter, r *http.Request) {
	tc, _ := middleware.Tenant(r.Context())
	q := r.URL.Query()

	limit := int32(20)
	if raw := strings.TrimSpace(q.Get("limit")); raw != "" {
		v, err := strconv.Atoi(raw)
		if err != nil || v < 1 || v > 100 {
			middleware.WriteError(w, r, http.StatusBadRequest, "VALIDATION_ERROR", "limit must be between 1 and 100")
			return
		}
		limit = int32(v)
	}

	includeResolved := false
	if raw := strings.TrimSpace(q.Get("include_resolved")); raw != "" {
		b, err := strconv.ParseBool(raw)
		if err != nil {
			middleware.WriteError(w, r, http.StatusBadRequest, "VALIDATION_ERROR", "include_resolved must be boolean")
			return
		}
		includeResolved = b
	}

	params := sqlcgen.ListDLQJobsKeysetParams{
		TenantID:        tc.TenantID,
		IncludeResolved: includeResolved,
		PageLimit:       limit + 1,
	}
	if raw := strings.TrimSpace(q.Get("cursor")); raw != "" {
		ts, id, err := repository.DecodeCursor(raw)
		if err != nil {
			middleware.WriteError(w, r, http.StatusBadRequest, "VALIDATION_ERROR", "invalid cursor")
			return
		}
		params.CursorCreatedAt = &ts
		params.CursorID = &id
	}

	rows, err := s.store.ListDLQJobsKeyset(r.Context(), params)
	if err != nil {
		middleware.WriteError(w, r, http.StatusInternalServerError, "INTERNAL_ERROR", "failed to list dlq jobs")
		return
	}

	hasMore := false
	if len(rows) > int(limit) {
		hasMore = true
		rows = rows[:limit]
	}

	items := make([]map[string]any, 0, len(rows))
	for _, row := range rows {
		items = append(items, map[string]any{
			"id":                row.ID,
			"tenant_id":         row.TenantID,
			"call_id":           row.CallID,
			"stream_message_id": row.StreamMessageID,
			"payload":           json.RawMessage(row.Payload),
			"error_message":     row.ErrorMessage,
			"attempts":          row.Attempts,
			"resolved_at":       row.ResolvedAt,
			"created_at":        row.CreatedAt,
		})
	}

	var nextCursor *string
	if hasMore && len(rows) > 0 {
		last := rows[len(rows)-1]
		c := repository.EncodeCursor(last.CreatedAt, last.ID)
		nextCursor = &c
	}

	middleware.WriteJSON(w, http.StatusOK, map[string]any{
		"items":       items,
		"next_cursor": nextCursor,
		"has_more":    hasMore,
	})
}

func (s *Server) handleRetryDLQJob(w http.ResponseWriter, r *http.Request) {
	tc, _ := middleware.Tenant(r.Context())

	dlqID, err := uuid.Parse(r.PathValue("id"))
	if err != nil {
		middleware.WriteError(w, r, http.StatusBadRequest, "VALIDATION_ERROR", "invalid dlq job id")
		return
	}

	job, err := s.store.GetDLQJobByID(r.Context(), sqlcgen.GetDLQJobByIDParams{
		ID:       dlqID,
		TenantID: tc.TenantID,
	})
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			middleware.WriteError(w, r, http.StatusNotFound, "NOT_FOUND", "dlq job not found")
			return
		}
		middleware.WriteError(w, r, http.StatusInternalServerError, "INTERNAL_ERROR", "failed to fetch dlq job")
		return
	}
	if job.ResolvedAt != nil {
		middleware.WriteError(w, r, http.StatusConflict, "CONFLICT", "dlq job is already resolved")
		return
	}

	var payloadMap map[string]any
	if err := json.Unmarshal(job.Payload, &payloadMap); err != nil {
		payloadMap = map[string]any{}
	}
	newEventID := uuid.NewString()
	payloadMap["event_id"] = newEventID
	payloadMap["attempt"] = 1
	idempotencyKey, _ := payloadMap["idempotency_key"].(string)

	requeuedPayload, err := json.Marshal(payloadMap)
	if err != nil {
		middleware.WriteError(w, r, http.StatusInternalServerError, "INTERNAL_ERROR", "failed to prepare retry payload")
		return
	}

	var resolved sqlcgen.DlqJob
	var streamMsgID string

	txErr := s.store.WithTx(r.Context(), func(q *sqlcgen.Queries) error {
		var rErr error
		resolved, rErr = q.ResolveDLQJob(r.Context(), sqlcgen.ResolveDLQJobParams{
			ID:       job.ID,
			TenantID: tc.TenantID,
		})
		if rErr != nil {
			return rErr
		}
		if job.CallID != nil {
			_, _ = q.MarkCallQueuedFromDLQ(r.Context(), sqlcgen.MarkCallQueuedFromDLQParams{
				ID:       *job.CallID,
				TenantID: tc.TenantID,
			})
		}
		var pubErr error
		streamMsgID, pubErr = outbox.PublishStreamEvent(
			r.Context(),
			s.rdb,
			outbox.StreamCallsCompleted,
			newEventID,
			"call.completed",
			requeuedPayload,
		)
		return pubErr
	})
	if txErr != nil {
		if errors.Is(txErr, pgx.ErrNoRows) {
			middleware.WriteError(w, r, http.StatusConflict, "CONFLICT", "dlq job was already resolved")
			return
		}
		middleware.WriteError(w, r, http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "failed to requeue dlq job")
		return
	}

	middleware.WriteJSON(w, http.StatusAccepted, map[string]any{
		"dlq_job_id":        resolved.ID,
		"call_id":           resolved.CallID,
		"idempotency_key":   idempotencyKey,
		"stream_message_id": streamMsgID,
		"status":            "queued",
		"retried_at":        resolved.ResolvedAt,
	})
}

func buildSignedHeaders(deliveryID uuid.UUID, eventType, secret string, rawPayload []byte, ts time.Time) map[string]string {
	unixTS := strconv.FormatInt(ts.UTC().Unix(), 10)
	mac := hmac.New(sha256.New, []byte(secret))
	_, _ = mac.Write([]byte(unixTS + "." + string(rawPayload)))
	sig := hex.EncodeToString(mac.Sum(nil))
	return map[string]string{
		"X-ChatterBetter-Timestamp":   unixTS,
		"X-ChatterBetter-Signature":   fmt.Sprintf("t=%s,v1=%s", unixTS, sig),
		"X-ChatterBetter-Event":       eventType,
		"X-ChatterBetter-Delivery-Id": deliveryID.String(),
	}
}

func randomHex(numBytes int) (string, error) {
	b := make([]byte, numBytes)
	if _, err := rand.Read(b); err != nil {
		return "", err
	}
	return hex.EncodeToString(b), nil
}
