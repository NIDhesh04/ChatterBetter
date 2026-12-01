package ws

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"os"
	"strings"
	"sync"
	"time"

	"github.com/chatterbetter/chatterbetter/gateway/internal/metrics"
	"github.com/chatterbetter/chatterbetter/gateway/internal/middleware"
	"github.com/chatterbetter/chatterbetter/gateway/internal/repository"
	"github.com/chatterbetter/chatterbetter/gateway/internal/repository/sqlcgen"
	"github.com/chatterbetter/chatterbetter/gateway/internal/storage"
	"github.com/google/uuid"
	"github.com/gorilla/websocket"
	"github.com/jackc/pgx/v5"
	"github.com/redis/go-redis/v9"
)

const (
	pingInterval   = 15 * time.Second
	readTimeout    = 45 * time.Second
	writeTimeout   = 5 * time.Second
	segmentFlushAt = 25
)

type outboundMsg struct {
	msgType int
	data    []byte
	closeWS bool
}

// Hub manages concurrent WebSocket ingestion streams and graceful shutdown.
type Hub struct {
	store       *repository.Store
	rdb         *redis.Client
	storage     storage.ObjectStorage
	tokens      *middleware.StreamTokenManager
	limiter     *middleware.RateLimiter
	metrics     *metrics.Metrics
	logger      *slog.Logger
	upgrader    websocket.Upgrader
	wg          sync.WaitGroup
	shutdownCtx context.Context
	cancelAll   context.CancelFunc
}

// NewHub initializes a concurrent WebSocket ingestion hub.
func NewHub(
	store *repository.Store,
	rdb *redis.Client,
	objStorage storage.ObjectStorage,
	tokens *middleware.StreamTokenManager,
	limiter *middleware.RateLimiter,
	m *metrics.Metrics,
	logger *slog.Logger,
) *Hub {
	if logger == nil {
		logger = slog.Default()
	}
	ctx, cancel := context.WithCancel(context.Background())
	return &Hub{
		store:   store,
		rdb:     rdb,
		storage: objStorage,
		tokens:  tokens,
		limiter: limiter,
		metrics: m,
		logger:  logger,
		upgrader: websocket.Upgrader{
			ReadBufferSize:  MaxFrameBytes,
			WriteBufferSize: MaxFrameBytes,
			CheckOrigin: func(r *http.Request) bool {
				return true
			},
		},
		shutdownCtx: ctx,
		cancelAll:   cancel,
	}
}

// Shutdown signals all active WebSocket connections to drain and waits up to ctx deadline.
func (h *Hub) Shutdown(ctx context.Context) error {
	h.cancelAll()
	done := make(chan struct{})
	go func() {
		h.wg.Wait()
		close(done)
	}()
	select {
	case <-done:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

// ServeWS handles WS /v1/calls/{id}/stream upgrades and runs isolated read/write pumps.
func (h *Hub) ServeWS(w http.ResponseWriter, r *http.Request) {
	callID, err := uuid.Parse(r.PathValue("id"))
	if err != nil {
		middleware.WriteError(w, r, http.StatusBadRequest, "VALIDATION_ERROR", "invalid call id")
		return
	}

	claims, status, code, msg := h.authenticateUpgrade(r, callID)
	if code != "" {
		middleware.WriteError(w, r, status, code, msg)
		return
	}

	call, err := h.store.GetCallByID(r.Context(), sqlcgen.GetCallByIDParams{
		ID:       callID,
		TenantID: claims.TenantID,
	})
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			middleware.WriteError(w, r, http.StatusNotFound, "NOT_FOUND", "call not found")
			return
		}
		middleware.WriteError(w, r, http.StatusServiceUnavailable, "SERVICE_UNAVAILABLE", "failed to load call")
		return
	}
	if call.Status != "ingesting" {
		middleware.WriteError(w, r, http.StatusConflict, "CONFLICT", "call is not in ingesting state")
		return
	}

	conn, err := h.upgrader.Upgrade(w, r, nil)
	if err != nil {
		h.logger.Warn("ws_upgrade_failed", slog.String("call_id", callID.String()), slog.String("error", err.Error()))
		return
	}

	connLogger := middleware.Logger(r.Context()).With(
		slog.String("tenant_id", claims.TenantID.String()),
		slog.String("call_id", callID.String()),
	)

	h.wg.Add(1)
	if h.metrics != nil {
		h.metrics.WSActiveStreams.Inc()
	}

	go h.runSession(conn, claims, connLogger)
}

func (h *Hub) authenticateUpgrade(r *http.Request, callID uuid.UUID) (middleware.StreamTokenClaims, int, string, string) {
	var claims middleware.StreamTokenClaims

	if token := strings.TrimSpace(r.URL.Query().Get("token")); token != "" {
		parsed, err := h.tokens.Verify(token)
		if err != nil {
			return claims, http.StatusUnauthorized, "UNAUTHORIZED", "invalid or expired stream token"
		}
		if parsed.CallID != callID {
			return claims, http.StatusUnauthorized, "UNAUTHORIZED", "stream token does not match call_id"
		}
		return parsed, 0, "", ""
	}

	if rawAuth := strings.TrimSpace(r.Header.Get("Authorization")); rawAuth != "" {
		parts := strings.SplitN(rawAuth, " ", 2)
		if len(parts) != 2 || !strings.EqualFold(parts[0], "Bearer") {
			return claims, http.StatusUnauthorized, "UNAUTHORIZED", "invalid Authorization header"
		}
		tc, err := middleware.ResolveAPIKey(r.Context(), h.store, h.rdb, strings.TrimSpace(parts[1]))
		if err != nil {
			return claims, http.StatusUnauthorized, "UNAUTHORIZED", "invalid or revoked API key"
		}
		if h.limiter != nil {
			res, rlErr := h.limiter.Check(r.Context(), tc.TenantID, "ws_connect", tc.RateLimitRPM)
			if rlErr == nil && !res.Allowed {
				if h.metrics != nil {
					h.metrics.RateLimitRejections.Inc()
				}
				return claims, http.StatusTooManyRequests, "RATE_LIMIT_EXCEEDED", "per-tenant rate limit exceeded"
			}
		}
		rubric, rErr := h.store.GetActiveRubricByTenant(r.Context(), tc.TenantID)
		if rErr != nil {
			return claims, http.StatusNotFound, "NOT_FOUND", "no active rubric configured for tenant"
		}
		return middleware.StreamTokenClaims{
			CallID:        callID,
			TenantID:      tc.TenantID,
			RubricID:      rubric.ID,
			RubricVersion: rubric.Version,
			Mode:          "audio_pcm",
		}, 0, "", ""
	}

	return claims, http.StatusUnauthorized, "UNAUTHORIZED", "missing stream token or API key"
}

func (h *Hub) runSession(conn *websocket.Conn, claims middleware.StreamTokenClaims, logger *slog.Logger) {
	defer func() {
		_ = conn.Close()
		if h.metrics != nil {
			h.metrics.WSActiveStreams.Dec()
		}
		h.wg.Done()
	}()

	ctx, cancel := context.WithCancel(h.shutdownCtx)
	defer cancel()

	sendCh := make(chan outboundMsg, SendChannelCap)
	writeDone := make(chan struct{})

	// Write Pump exclusively owns socket writes and 15s ping heartbeats.
	go func() {
		defer close(writeDone)
		h.writePump(ctx, conn, sendCh, logger)
	}()

	h.readPump(ctx, cancel, conn, sendCh, claims, logger)
	<-writeDone
}

func (h *Hub) writePump(ctx context.Context, conn *websocket.Conn, sendCh <-chan outboundMsg, logger *slog.Logger) {
	ticker := time.NewTicker(pingInterval)
	defer ticker.Stop()

	for {
		select {
		case <-ctx.Done():
			_ = conn.WriteControl(
				websocket.CloseMessage,
				websocket.FormatCloseMessage(websocket.CloseGoingAway, "server shutting down"),
				time.Now().Add(writeTimeout),
			)
			return

		case msg, ok := <-sendCh:
			if !ok {
				return
			}
			_ = conn.SetWriteDeadline(time.Now().Add(writeTimeout))
			if msg.msgType == websocket.CloseMessage {
				_ = conn.WriteMessage(websocket.CloseMessage, msg.data)
				return
			}
			if err := conn.WriteMessage(msg.msgType, msg.data); err != nil {
				logger.Warn("ws_write_failed", slog.String("error", err.Error()))
				return
			}
			if msg.closeWS {
				_ = conn.WriteMessage(websocket.CloseMessage, websocket.FormatCloseMessage(websocket.CloseNormalClosure, "stream completed"))
				return
			}

		case <-ticker.C:
			_ = conn.SetWriteDeadline(time.Now().Add(writeTimeout))
			if err := conn.WriteMessage(websocket.PingMessage, nil); err != nil {
				return
			}
		}
	}
}

func (h *Hub) readPump(
	ctx context.Context,
	cancel context.CancelFunc,
	conn *websocket.Conn,
	sendCh chan outboundMsg,
	claims middleware.StreamTokenClaims,
	logger *slog.Logger,
) {
	defer close(sendCh)

	conn.SetReadLimit(MaxFrameBytes)
	_ = conn.SetReadDeadline(time.Now().Add(readTimeout))
	conn.SetPongHandler(func(string) error {
		return conn.SetReadDeadline(time.Now().Add(readTimeout))
	})

	var (
		lastSeqID       uint32
		totalChunks     uint32
		maxEndMs        int32
		hasPreTranscript bool
		pcmBuffer       *os.File
		pcmBytesWritten int64
		segmentBatch    []sqlcgen.BatchInsertTranscriptSegmentsParams
	)
	defer func() {
		if pcmBuffer != nil {
			name := pcmBuffer.Name()
			_ = pcmBuffer.Close()
			_ = os.Remove(name)
		}
	}()

	enqueue := func(msg outboundMsg) bool {
		select {
		case sendCh <- msg:
			return true
		default:
			// Slow client backpressure protection: close with 1008 Policy Violation.
			logger.Warn("ws_backpressure_close")
			select {
			case sendCh <- outboundMsg{
				msgType: websocket.CloseMessage,
				data:    websocket.FormatCloseMessage(websocket.ClosePolicyViolation, "slow consumer backpressure"),
			}:
			default:
			}
			cancel()
			return false
		}
	}

	sendJSON := func(v any, closeAfter bool) bool {
		b, err := json.Marshal(v)
		if err != nil {
			return false
		}
		return enqueue(outboundMsg{msgType: websocket.TextMessage, data: b, closeWS: closeAfter})
	}

	failProtocol := func(closeCode int, errCode, message string, seqID *uint32) {
		logger.Warn(
			"ws_protocol_error",
			slog.String("code", errCode),
			slog.String("message", message),
			slog.Int("close_code", closeCode),
		)
		_ = sendJSON(ErrorFrame{
			Type:    "error",
			Code:    errCode,
			Message: message,
			SeqID:   seqID,
			Fatal:   true,
		}, false)
		enqueue(outboundMsg{
			msgType: websocket.CloseMessage,
			data:    websocket.FormatCloseMessage(closeCode, errCode),
		})
	}

	for {
		if ctx.Err() != nil {
			return
		}

		msgType, raw, err := conn.ReadMessage()
		if err != nil {
			if websocket.IsUnexpectedCloseError(err, websocket.CloseNormalClosure, websocket.CloseGoingAway) {
				logger.Warn("ws_read_error", slog.String("error", err.Error()))
			}
			return
		}
		receivedAt := time.Now()
		_ = conn.SetReadDeadline(receivedAt.Add(readTimeout))

		switch msgType {
		case websocket.BinaryMessage:
			frame, parseErr := ParseBinaryAudioFrame(raw)
			if parseErr != nil {
				failProtocol(websocket.ClosePolicyViolation, "INVALID_BINARY_FRAME", parseErr.Error(), nil)
				return
			}
			if frame.SeqID == 0 || frame.SeqID != lastSeqID+1 {
				seq := frame.SeqID
				failProtocol(
					websocket.ClosePolicyViolation,
					"NON_MONOTONIC_SEQ_ID",
					fmt.Sprintf("expected seq_id %d, got %d", lastSeqID+1, frame.SeqID),
					&seq,
				)
				return
			}

			if pcmBuffer == nil {
				tmp, tmpErr := os.CreateTemp("", fmt.Sprintf("cb-%s-*.pcm", claims.CallID.String()))
				if tmpErr != nil {
					failProtocol(websocket.CloseInternalServerErr, "INTERNAL_ERROR", "failed to allocate audio buffer", nil)
					return
				}
				pcmBuffer = tmp
			}
			n, writeErr := pcmBuffer.Write(frame.PCMData)
			if writeErr != nil {
				failProtocol(websocket.CloseInternalServerErr, "INTERNAL_ERROR", "failed to buffer audio frame", nil)
				return
			}
			pcmBytesWritten += int64(n)
			lastSeqID = frame.SeqID
			totalChunks++

			sampleMs := int32(len(frame.PCMData) / 2 * 1000 / PCMSampleRateHz)
			if end := int32(frame.StartMs) + sampleMs; end > maxEndMs {
				maxEndMs = end
			}

			if !sendJSON(AckFrame{
				Type:         "ack",
				SeqID:        frame.SeqID,
				ReceivedAtMs: time.Now().UTC().UnixMilli(),
			}, false) {
				return
			}
			if h.metrics != nil {
				h.metrics.WSAckLatencyMs.Observe(float64(time.Since(receivedAt).Microseconds()) / 1000.0)
			}

		case websocket.TextMessage:
			var env ClientEnvelope
			if jsonErr := json.Unmarshal(raw, &env); jsonErr != nil {
				failProtocol(websocket.ClosePolicyViolation, "INVALID_JSON_FRAME", "malformed JSON frame", nil)
				return
			}

			switch env.Type {
			case "chunk":
				var chunk ChunkFrame
				if jsonErr := json.Unmarshal(raw, &chunk); jsonErr != nil {
					failProtocol(websocket.ClosePolicyViolation, "INVALID_CHUNK_FRAME", "malformed chunk frame", nil)
					return
				}
				if chunk.SeqID == 0 || chunk.SeqID != lastSeqID+1 {
					seq := chunk.SeqID
					failProtocol(
						websocket.ClosePolicyViolation,
						"NON_MONOTONIC_SEQ_ID",
						fmt.Sprintf("expected seq_id %d, got %d", lastSeqID+1, chunk.SeqID),
						&seq,
					)
					return
				}
				speaker := normalizeSpeaker(chunk.Speaker)
				if chunk.StartMs < 0 || chunk.EndMs < chunk.StartMs {
					seq := chunk.SeqID
					failProtocol(websocket.ClosePolicyViolation, "INVALID_TIMESTAMPS", "end_ms must be >= start_ms >= 0", &seq)
					return
				}

				hasPreTranscript = true
				segmentBatch = append(segmentBatch, sqlcgen.BatchInsertTranscriptSegmentsParams{
					CallID:   claims.CallID,
					TenantID: claims.TenantID,
					SeqID:    int32(chunk.SeqID),
					Speaker:  speaker,
					StartMs:  chunk.StartMs,
					EndMs:    chunk.EndMs,
					Text:     chunk.Text,
				})
				if len(segmentBatch) >= segmentFlushAt {
					if _, dbErr := h.store.BatchInsertTranscriptSegments(ctx, segmentBatch); dbErr != nil {
						failProtocol(websocket.CloseInternalServerErr, "INTERNAL_ERROR", "failed to persist transcript batch", nil)
						return
					}
					segmentBatch = segmentBatch[:0]
				}

				lastSeqID = chunk.SeqID
				totalChunks++
				if chunk.EndMs > maxEndMs {
					maxEndMs = chunk.EndMs
				}

				if !sendJSON(AckFrame{
					Type:         "ack",
					SeqID:        chunk.SeqID,
					ReceivedAtMs: time.Now().UTC().UnixMilli(),
				}, false) {
					return
				}
				if h.metrics != nil {
					h.metrics.WSAckLatencyMs.Observe(float64(time.Since(receivedAt).Microseconds()) / 1000.0)
				}

			case "end_stream":
				var endFrame EndStreamFrame
				if jsonErr := json.Unmarshal(raw, &endFrame); jsonErr != nil {
					failProtocol(websocket.ClosePolicyViolation, "INVALID_END_STREAM", "malformed end_stream frame", nil)
					return
				}

				if len(segmentBatch) > 0 {
					if _, dbErr := h.store.BatchInsertTranscriptSegments(ctx, segmentBatch); dbErr != nil {
						failProtocol(websocket.CloseInternalServerErr, "INTERNAL_ERROR", "failed to persist final transcript batch", nil)
						return
					}
					segmentBatch = segmentBatch[:0]
				}

				var audioKeyPtr *string
				if pcmBuffer != nil && pcmBytesWritten > 0 {
					if _, seekErr := pcmBuffer.Seek(0, io.SeekStart); seekErr != nil {
						failProtocol(websocket.CloseInternalServerErr, "INTERNAL_ERROR", "failed to read buffered audio", nil)
						return
					}
					pcmRaw, readErr := io.ReadAll(pcmBuffer)
					if readErr != nil {
						failProtocol(websocket.CloseInternalServerErr, "INTERNAL_ERROR", "failed to read buffered audio", nil)
						return
					}
					wavBytes := storage.WrapPCMAsWAV(pcmRaw, PCMSampleRateHz, PCMChannels, PCMBitsPerSample)
					objKey := fmt.Sprintf("tenants/%s/calls/%s.wav", claims.TenantID.String(), claims.CallID.String())
					if h.storage != nil {
						if upErr := h.storage.PutAudio(ctx, objKey, bytes.NewReader(wavBytes), int64(len(wavBytes)), "audio/wav"); upErr != nil {
							logger.Error("audio_upload_failed", slog.String("error", upErr.Error()))
							failProtocol(websocket.CloseInternalServerErr, "INTERNAL_ERROR", "failed to upload call audio", nil)
							return
						}
					}
					audioKeyPtr = &objKey
				}

				durationMs := endFrame.DurationMs
				if durationMs <= 0 {
					durationMs = maxEndMs
				}
				finalChunks := endFrame.TotalChunks
				if finalChunks == 0 {
					finalChunks = totalChunks
				}

				_, _, txErr := h.store.CompleteCallWithOutbox(ctx, repository.CompleteCallParams{
					CallID:           claims.CallID,
					TenantID:         claims.TenantID,
					RubricID:         claims.RubricID,
					RubricVersion:    claims.RubricVersion,
					AudioObjectKey:   audioKeyPtr,
					DurationMs:       &durationMs,
					HasPreTranscript: hasPreTranscript && audioKeyPtr == nil,
				})
				if txErr != nil {
					logger.Error("complete_call_outbox_failed", slog.String("error", txErr.Error()))
					failProtocol(websocket.CloseInternalServerErr, "INTERNAL_ERROR", "failed to enqueue call completion", nil)
					return
				}

				_ = sendJSON(StreamClosedFrame{
					Type:        "stream_closed",
					CallID:      claims.CallID.String(),
					Status:      "queued",
					TotalChunks: finalChunks,
					DurationMs:  durationMs,
				}, true)
				return

			default:
				failProtocol(websocket.ClosePolicyViolation, "UNKNOWN_FRAME_TYPE", fmt.Sprintf("unsupported frame type %q", env.Type), nil)
				return
			}
		}
	}
}

func normalizeSpeaker(raw string) string {
	switch strings.ToLower(strings.TrimSpace(raw)) {
	case "agent":
		return "agent"
	case "customer":
		return "customer"
	case "system":
		return "system"
	default:
		return "unknown"
	}
}
