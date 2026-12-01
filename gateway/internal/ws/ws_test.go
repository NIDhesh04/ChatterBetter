package ws_test

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/chatterbetter/chatterbetter/gateway/internal/metrics"
	"github.com/chatterbetter/chatterbetter/gateway/internal/middleware"
	"github.com/chatterbetter/chatterbetter/gateway/internal/repository"
	"github.com/chatterbetter/chatterbetter/gateway/internal/repository/sqlcgen"
	"github.com/chatterbetter/chatterbetter/gateway/internal/ws"
	"github.com/google/uuid"
	"github.com/gorilla/websocket"
)

type memoryStorage struct {
	mu      sync.Mutex
	objects map[string][]byte
}

func newMemoryStorage() *memoryStorage {
	return &memoryStorage{objects: make(map[string][]byte)}
}

func (m *memoryStorage) PutAudio(_ context.Context, objectKey string, r io.Reader, _ int64, _ string) error {
	b, err := io.ReadAll(r)
	if err != nil {
		return err
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	m.objects[objectKey] = b
	return nil
}

func (m *memoryStorage) PresignGetAudio(_ context.Context, objectKey string, expiry time.Duration) (string, time.Time, error) {
	return "http://localhost:9000/" + objectKey, time.Now().UTC().Add(expiry), nil
}

func (m *memoryStorage) get(key string) ([]byte, bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	b, ok := m.objects[key]
	return b, ok
}

func testDBURL() string {
	if v := os.Getenv("TEST_DATABASE_URL"); v != "" {
		return v
	}
	return "postgres://chatterbetter:chatterbetter_dev_pw@postgres:5432/chatterbetter?sslmode=disable"
}

func setupWSTestStore(t *testing.T) (*repository.Store, uuid.UUID, uuid.UUID, int32, func()) {
	t.Helper()
	ctx := context.Background()
	pool, err := repository.NewPool(ctx, testDBURL())
	if err != nil {
		t.Fatalf("connect postgres: %v", err)
	}
	store := repository.NewStore(pool)

	tenant, err := store.CreateTenant(ctx, sqlcgen.CreateTenantParams{
		Name:         "ws-test-" + uuid.NewString(),
		PlanTier:     "starter",
		RateLimitRpm: 120,
	})
	if err != nil {
		pool.Close()
		t.Fatalf("create tenant: %v", err)
	}

	criteria, _ := json.Marshal([]map[string]any{
		{"criterion_id": "c1", "label": "Greeting", "description": "Greeted", "weight": 100, "mandatory_compliance": false},
	})
	rubric, err := store.CreateRubric(ctx, sqlcgen.CreateRubricParams{
		TenantID:     tenant.ID,
		Name:         "WS Test Rubric",
		Version:      1,
		CriteriaJson: criteria,
		IsActive:     true,
	})
	if err != nil {
		_, _ = pool.Exec(ctx, "DELETE FROM tenants WHERE id = $1", tenant.ID)
		pool.Close()
		t.Fatalf("create rubric: %v", err)
	}

	cleanup := func() {
		_, _ = pool.Exec(context.Background(), "DELETE FROM tenants WHERE id = $1", tenant.ID)
		pool.Close()
	}
	return store, tenant.ID, rubric.ID, rubric.Version, cleanup
}

func TestBinaryAudioFrameEncodeDecode(t *testing.T) {
	pcm := make([]byte, 3200) // 100ms of 16kHz Int16 mono PCM
	raw, err := ws.EncodeBinaryAudioFrame(7, 1500, pcm)
	if err != nil {
		t.Fatalf("encode binary frame: %v", err)
	}
	if len(raw) != ws.BinaryHeaderBytes+len(pcm) {
		t.Fatalf("expected %d bytes, got %d", ws.BinaryHeaderBytes+len(pcm), len(raw))
	}

	parsed, err := ws.ParseBinaryAudioFrame(raw)
	if err != nil {
		t.Fatalf("parse binary frame: %v", err)
	}
	if parsed.SeqID != 7 || parsed.StartMs != 1500 || !bytes.Equal(parsed.PCMData, pcm) {
		t.Fatalf("unexpected parsed frame: seq=%d start=%d len=%d", parsed.SeqID, parsed.StartMs, len(parsed.PCMData))
	}

	if _, err := ws.ParseBinaryAudioFrame(make([]byte, ws.MaxFrameBytes+1)); err == nil {
		t.Fatal("expected error for frame > 64KB")
	}
	if _, err := ws.ParseBinaryAudioFrame(make([]byte, ws.BinaryHeaderBytes+3)); err == nil {
		t.Fatal("expected error for odd-length PCM payload")
	}
}

func TestWebSocketBinaryStreamingAndOutbox(t *testing.T) {
	store, tenantID, rubricID, rubricVer, cleanup := setupWSTestStore(t)
	defer cleanup()

	ctx := context.Background()
	call, err := store.CreateCall(ctx, sqlcgen.CreateCallParams{
		TenantID:  tenantID,
		AgentName: "Test Agent",
		Language:  "hi-en",
	})
	if err != nil {
		t.Fatalf("create call: %v", err)
	}

	memStore := newMemoryStorage()
	tokens := middleware.NewStreamTokenManager("test-secret")
	m := metrics.NewMetrics()
	hub := ws.NewHub(store, nil, memStore, tokens, nil, m, slog.New(slog.NewTextHandler(io.Discard, nil)))
	defer func() { _ = hub.Shutdown(context.Background()) }()

	mux := newTestWSMux(hub)
	ts := httptest.NewServer(mux)
	defer ts.Close()

	tok, _, err := tokens.Issue(middleware.StreamTokenClaims{
		CallID:        call.ID,
		TenantID:      tenantID,
		RubricID:      rubricID,
		RubricVersion: rubricVer,
		Mode:          "audio_pcm",
	}, 5*time.Minute)
	if err != nil {
		t.Fatalf("issue token: %v", err)
	}

	wsURL := "ws" + strings.TrimPrefix(ts.URL, "http") + "/v1/calls/" + call.ID.String() + "/stream?token=" + tok
	conn, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
	if err != nil {
		t.Fatalf("dial ws: %v", err)
	}
	defer func() { _ = conn.Close() }()

	pcmChunk := make([]byte, 3200)
	for seq := uint32(1); seq <= 3; seq++ {
		frame, err := ws.EncodeBinaryAudioFrame(seq, (seq-1)*100, pcmChunk)
		if err != nil {
			t.Fatalf("encode frame %d: %v", seq, err)
		}
		if err := conn.WriteMessage(websocket.BinaryMessage, frame); err != nil {
			t.Fatalf("write binary frame %d: %v", seq, err)
		}

		var ack ws.AckFrame
		if err := conn.ReadJSON(&ack); err != nil {
			t.Fatalf("read ack %d: %v", seq, err)
		}
		if ack.Type != "ack" || ack.SeqID != seq || ack.ReceivedAtMs <= 0 {
			t.Fatalf("unexpected ack: %+v", ack)
		}
	}

	if err := conn.WriteJSON(ws.EndStreamFrame{
		Type:        "end_stream",
		TotalChunks: 3,
		DurationMs:  300,
	}); err != nil {
		t.Fatalf("write end_stream: %v", err)
	}

	var closed ws.StreamClosedFrame
	if err := conn.ReadJSON(&closed); err != nil {
		t.Fatalf("read stream_closed: %v", err)
	}
	if closed.Type != "stream_closed" || closed.Status != "queued" || closed.TotalChunks != 3 {
		t.Fatalf("unexpected stream_closed: %+v", closed)
	}

	updatedCall, err := store.GetCallByID(ctx, sqlcgen.GetCallByIDParams{ID: call.ID, TenantID: tenantID})
	if err != nil {
		t.Fatalf("get updated call: %v", err)
	}
	if updatedCall.Status != "queued" || updatedCall.AudioObjectKey == nil {
		t.Fatalf("expected queued call with audio_object_key, got status=%s key=%v", updatedCall.Status, updatedCall.AudioObjectKey)
	}

	wavBytes, ok := memStore.get(*updatedCall.AudioObjectKey)
	if !ok || len(wavBytes) != 44+3*len(pcmChunk) || string(wavBytes[:4]) != "RIFF" {
		t.Fatalf("expected valid WAV object in storage, got ok=%v len=%d", ok, len(wavBytes))
	}

	var outboxCount int
	if err := store.Pool().QueryRow(ctx, "SELECT COUNT(*) FROM outbox_events WHERE aggregate_id = $1 AND status = 'pending'", call.ID).Scan(&outboxCount); err != nil {
		t.Fatalf("query outbox: %v", err)
	}
	if outboxCount != 1 {
		t.Fatalf("expected 1 pending outbox event, got %d", outboxCount)
	}
}

func TestWebSocketRejectsNonMonotonicSeqID(t *testing.T) {
	store, tenantID, rubricID, rubricVer, cleanup := setupWSTestStore(t)
	defer cleanup()

	ctx := context.Background()
	call, err := store.CreateCall(ctx, sqlcgen.CreateCallParams{
		TenantID:  tenantID,
		AgentName: "Test Agent",
		Language:  "en",
	})
	if err != nil {
		t.Fatalf("create call: %v", err)
	}

	tokens := middleware.NewStreamTokenManager("test-secret")
	hub := ws.NewHub(store, nil, newMemoryStorage(), tokens, nil, metrics.NewMetrics(), slog.New(slog.NewTextHandler(io.Discard, nil)))
	defer func() { _ = hub.Shutdown(context.Background()) }()

	ts := httptest.NewServer(newTestWSMux(hub))
	defer ts.Close()

	tok, _, _ := tokens.Issue(middleware.StreamTokenClaims{
		CallID:        call.ID,
		TenantID:      tenantID,
		RubricID:      rubricID,
		RubricVersion: rubricVer,
		Mode:          "audio_pcm",
	}, 5*time.Minute)

	wsURL := "ws" + strings.TrimPrefix(ts.URL, "http") + "/v1/calls/" + call.ID.String() + "/stream?token=" + tok
	conn, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
	if err != nil {
		t.Fatalf("dial ws: %v", err)
	}
	defer func() { _ = conn.Close() }()

	badFrame, _ := ws.EncodeBinaryAudioFrame(2, 0, make([]byte, 320))
	if err := conn.WriteMessage(websocket.BinaryMessage, badFrame); err != nil {
		t.Fatalf("write bad frame: %v", err)
	}

	var errFrame ws.ErrorFrame
	if err := conn.ReadJSON(&errFrame); err != nil {
		t.Fatalf("read error frame: %v", err)
	}
	if errFrame.Type != "error" || errFrame.Code != "NON_MONOTONIC_SEQ_ID" || !errFrame.Fatal {
		t.Fatalf("unexpected error frame: %+v", errFrame)
	}
}

func TestWebSocketJSONChunkStreaming(t *testing.T) {
	store, tenantID, rubricID, rubricVer, cleanup := setupWSTestStore(t)
	defer cleanup()

	ctx := context.Background()
	call, err := store.CreateCall(ctx, sqlcgen.CreateCallParams{
		TenantID:  tenantID,
		AgentName: "Hinglish Sim Agent",
		Language:  "hi-en",
	})
	if err != nil {
		t.Fatalf("create call: %v", err)
	}

	tokens := middleware.NewStreamTokenManager("test-secret")
	hub := ws.NewHub(store, nil, newMemoryStorage(), tokens, nil, metrics.NewMetrics(), slog.New(slog.NewTextHandler(io.Discard, nil)))
	defer func() { _ = hub.Shutdown(context.Background()) }()

	ts := httptest.NewServer(newTestWSMux(hub))
	defer ts.Close()

	tok, _, _ := tokens.Issue(middleware.StreamTokenClaims{
		CallID:        call.ID,
		TenantID:      tenantID,
		RubricID:      rubricID,
		RubricVersion: rubricVer,
		Mode:          "transcript_chunks",
	}, 5*time.Minute)

	wsURL := "ws" + strings.TrimPrefix(ts.URL, "http") + "/v1/calls/" + call.ID.String() + "/stream?token=" + tok
	conn, _, err := websocket.DefaultDialer.Dial(wsURL, nil)
	if err != nil {
		t.Fatalf("dial ws: %v", err)
	}
	defer func() { _ = conn.Close() }()

	if err := conn.WriteJSON(ws.ChunkFrame{
		Type:    "chunk",
		SeqID:   1,
		Speaker: "customer",
		StartMs: 1000,
		EndMs:   4200,
		Text:    "Bhaiya mera order abhi tak dispatch nahi hua, refund chahiye.",
		IsFinal: true,
	}); err != nil {
		t.Fatalf("write chunk: %v", err)
	}

	var ack ws.AckFrame
	if err := conn.ReadJSON(&ack); err != nil {
		t.Fatalf("read ack: %v", err)
	}
	if ack.SeqID != 1 {
		t.Fatalf("expected seq_id 1, got %d", ack.SeqID)
	}

	if err := conn.WriteJSON(ws.EndStreamFrame{
		Type:        "end_stream",
		TotalChunks: 1,
		DurationMs:  4200,
	}); err != nil {
		t.Fatalf("write end_stream: %v", err)
	}

	var closed ws.StreamClosedFrame
	if err := conn.ReadJSON(&closed); err != nil {
		t.Fatalf("read stream_closed: %v", err)
	}

	segs, err := store.ListTranscriptSegmentsByCall(ctx, sqlcgen.ListTranscriptSegmentsByCallParams{
		CallID:   call.ID,
		TenantID: tenantID,
	})
	if err != nil || len(segs) != 1 {
		t.Fatalf("expected 1 persisted segment, got len=%d err=%v", len(segs), err)
	}

	var payloadBytes []byte
	if err := store.Pool().QueryRow(ctx, "SELECT payload FROM outbox_events WHERE aggregate_id = $1", call.ID).Scan(&payloadBytes); err != nil {
		t.Fatalf("query outbox payload: %v", err)
	}
	var p repository.CallCompletedOutboxPayload
	if err := json.Unmarshal(payloadBytes, &p); err != nil {
		t.Fatalf("unmarshal payload: %v", err)
	}
	if !p.HasPreTranscript {
		t.Fatal("expected has_pre_transcript=true for JSON chunk stream")
	}
}
