# ChatterBetter — Load Benchmark & Query Plan Verification Results

All benchmarks below were executed directly against the containerized local Docker Compose stack (**Go 1.24 Gateway**, **PostgreSQL 17**, **Redis 7**).

---

## 1. `k6` 500-Concurrent-Stream WebSocket + REST Benchmark

- **Script:** [bench/k6_ws_load.js](./k6_ws_load.js)
- **Workload:** Ramp `0 → 500` virtual users over `10s`, hold `500` concurrent active WebSocket streams for `15s`, ramp down `5s`. Each iteration creates a call (`POST /v1/calls`), authenticates the WebSocket handshake (`WS /v1/calls/{id}/stream`), streams `10` binary frames (`6,408` bytes each: 8-byte little-endian header `[uint32 seq_id][uint32 start_ms]` + `6,400` bytes 16kHz mono PCM16) spaced `250ms` apart, and verifies every monotonic `ack`.
- **Methodology Note:** Streams close cleanly after 10 acknowledged binary frames without sending `end_stream` so the benchmark isolates the Go gateway's HTTP/WS concurrency, Redis Lua rate limiter, and Postgres session initialization without saturating local CPU with 5,000+ simultaneous Whisper STT runs.

### Reproduce

```powershell
docker run --rm --network chatterbetter_default `
  -v "${PWD}/bench:/bench:ro" `
  grafana/k6 run /bench/k6_ws_load.js
```

*(Requires a benchmark tenant + API key matching `BENCH_API_KEY`.)*

### Observed Results

| Metric | Observed Value | Threshold / Target |
| :--- | :--- | :--- |
| **Max Concurrent VUs** | **500** (`0` interrupted) | 500+ concurrent streams |
| **Total Sessions (`POST /v1/calls` + WS)** | **5,237** (`163.55` sessions/s) | — |
| **Stream Success Rate (`ws_stream_ok`)** | **100.00%** (`5237 / 5237`) | `> 99%` |
| **HTTP Failure Rate (`http_req_failed`)** | **0.00%** (`0 / 5237`) | `0%` |
| **Binary PCM Frames Acked (`ws_acks_total`)** | **52,370** (`1,635.47` acks/s, `341 MB` sent) | — |
| **`POST /v1/calls` Latency** | `avg=3.5ms`, `p(95)=4.72ms` | — |
| **WebSocket Upgrade (`ws_connecting`)** | `avg=1.14ms`, `p(95)=1.79ms` | — |
| **Chunk Ack Latency (`ws_ack_latency_ms`)** | `avg=0.45ms` (`446µs`), `p(90)=1ms`, **`p(95)=1ms`**, `max=41ms` | **`p(95) < 50ms`** |

---

## 2. PostgreSQL 17 `EXPLAIN (ANALYZE, BUFFERS)` Index Verification

- **Script:** [bench/explain_analyze.sql](./explain_analyze.sql)
- **Dataset (isolated transaction, rolled back after measurement):** `5` tenants, `10,000` calls, `30,000` Hinglish/English `transcript_segments` (`0.5%`–`2%` selective search matches), `10,000` `qa_scorecards`, and `10,000` `outbox_events` (`9,950` `published`, `50` `pending`).

### Reproduce

```powershell
Get-Content -Raw bench/explain_analyze.sql | docker exec -i chatterbetter-postgres psql -U chatterbetter -d chatterbetter
```

### Observed Query Plans

| Query Pattern | Index Used | Plan Node | Planning Time | Execution Time | Buffers |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Keyset Cursor Pagination (`LIMIT 20`)** | `idx_calls_tenant_created` | `Index Scan` | `0.613 ms` | **`0.125 ms`** | `shared hit=4` |
| **Hinglish `'simple'` Full-Text Search** | `idx_segments_tsv_gin` + `calls_pkey` | `Bitmap Index Scan` → `Nested Loop` | `1.673 ms` | **`3.900 ms`** | `shared hit=1482` |
| **JSONB Compliance Flag Filter (`@>`)** | `idx_scorecards_findings_gin` (`jsonb_path_ops`) | `Bitmap Index Scan` → `Sort` | `0.506 ms` | **`0.414 ms`** | `shared hit=90` |
| **Transactional Outbox Claim (`LIMIT 25 FOR UPDATE SKIP LOCKED`)** | `idx_outbox_pending` (partial `WHERE status = 'pending'`) | `Index Scan` → `LockRows` | `0.357 ms` | **`0.050 ms`** | `shared hit=28` |
