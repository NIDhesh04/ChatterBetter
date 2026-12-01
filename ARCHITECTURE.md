# ChatterBetter — System Architecture

ChatterBetter is a multi-tenant, real-time conversation intelligence and asynchronous Auto-QA platform built for contact-center voice workflows (supporting English and Hinglish code-switched audio). It pairs a high-concurrency Go ingestion gateway, a Redis Streams event backbone, a Python FastAPI AI worker, PostgreSQL for transactional and analytical storage, and a React + WaveSurfer.js operations console.

## 1. Design Goals & Performance Targets

| Dimension | Target / Constraint | Architectural Mechanism |
| :--- | :--- | :--- |
| **Ingestion Concurrency** | 500+ simultaneous live audio/transcript streams | Go goroutine-per-connection read/write pumps with bounded channels |
| **Ack Latency** | Under 50ms p95 per ingested chunk | Non-blocking write path; heavy AI work fully decoupled via async queue |
| **Job Durability** | Zero silent drops between DB commit and queue publish | PostgreSQL Transactional Outbox (`outbox_events`) + poller to Redis Streams |
| **Failure Isolation** | Automatic recovery from STT/LLM timeouts or rate limits | Redis Consumer Groups, idempotency keys, exponential backoff, and DLQ replay |
| **Multi-Tenancy** | Strict tenant data isolation and fair usage | Hashed API keys, Redis sliding-window rate limits, tenant-scoped SQL queries |
| **Product Usability** | Immediate end-to-end evaluation without telephony hardware | 1-click Demo Mode with seeded Hinglish/English calls + browser stream simulator |

## 2. High-Level System Architecture

```text
+---------------------------------------------------------------------------------------------------+
|                                   REACT + VITE QA CONSOLE (web/)                                  |
|  +-----------------------+  +-----------------------+  +-------------------+  +----------------+  |
|  | Live Stream Sim       |  | Waveform & Sync       |  | Rubric & QA       |  | Ops, DLQ &     |  |
|  | (Mic / Replay)        |  | Studio (Audio)        |  | Calibration       |  | Webhooks       |  |
|  +-----------------------+  +-----------------------+  +-------------------+  +----------------+  |
+---------------------------------------------------------------------------------------------------+
          |                                           |                                 |
          | WS (PCM/JSON)                             | REST (JSON) + Presigned Audio URL
          v                                           v                                 v
+---------------------------------------------------------------------------------------------------+
|                            GO CONCURRENT INGESTION GATEWAY (gateway/)                             |
|  * Auth Middleware (SHA-256 API Key + Redis Cache) & Tenant Context                               |
|  * Per-Tenant Rate Limiter (Redis Lua Sliding Window)                                             |
|  * WebSocket Hub (Chunk Validation, Seq Acks, S3/MinIO Audio Buffering)                           |
|  * REST API (Calls, Scorecards, Rubrics, Overrides, DLQ/Webhook Replay)                           |
|  * Background Outbox Relay (Polls Postgres outbox_events -> Redis Streams)                        |
+---------------------------------------------------------------------------------------------------+
          |                                           |                                 |
          | Object Uploads                            | Atomic Tx Writes                | XADD Events
          v                                           v                                 v
+--------------------------+        +------------------------------------+        +-----------------+
| MinIO / S3               |        | PostgreSQL 17                      |        | Redis 7         |
| Raw & Norm.              |        | * Core Relational Data             |        | * Rate-Limit    |
| Audio Files              |        | * Transactional Outbox             |        |   Counters      |
| (.wav/.opus)             |        | * GIN + Composite Idx              |        | * API Key Auth  |
+--------------------------+        +------------------------------------+        |   Cache         |
          |                                           ^                           | * Streams (Jobs |
          | Download Audio                            | Persist Segments,         |   & DLQ)        |
          |                                           | Scorecards & Logs         +-----------------+
          |                                           |                                 |
          |                                           |                                 | XREADGROUP
          v                                           |                                 v
+---------------------------------------------------------------------------------------------------+
|                              PYTHON FASTAPI WORKER (worker/)                                      |
|  1. FFmpeg Normalize                                                                              |
|  2. Pluggable STT (Whisper / Sarvam)                                                              |
|  3. Metrics & Ratios                                                                              |
|  4. LLM Auto-QA Rubric                                                                            |
|  5. HMAC Webhook Push                                                                             |
+---------------------------------------------------------------------------------------------------+
                                                      |
                                                      | Signed POST
                                                      v
                                        +---------------------------+
                                        |   Tenant Webhook Target   |
                                        +---------------------------+
```

## 3. Monorepo & Service Topology

```text
chatterbetter/
├── gateway/                         # Go Ingestion & Core API Service
│   ├── cmd/server/main.go           # Entry point, DI wiring, graceful shutdown
│   └── internal/
│       ├── config/                  # Env parsing & validation
│       ├── middleware/              # Auth, tenant context, Redis rate limit, request ID
│       ├── ws/                      # Hub, client pumps, heartbeat, chunk framer
│       ├── handlers/                # REST endpoints (calls, rubrics, overrides, ops)
│       ├── repository/              # sqlc-generated queries & pgxpool wrapper
│       ├── outbox/                  # Transactional outbox relay worker
│       └── storage/                 # S3/MinIO client & presigned URL generator
├── worker/                          # Python FastAPI AI & Auto-QA Service
│   └── app/
│       ├── main.py                  # FastAPI health/metrics endpoints + worker lifespan
│       ├── consumer.py              # Redis Streams XREADGROUP loop, retries, DLQ routing
│       ├── stt/                     # Pluggable Transcriber interface (Whisper, Sarvam)
│       ├── qa/                      # Talk-ratio calculator + Pydantic LLM rubric grader
│       ├── webhooks/                # HMAC-SHA256 signer & retry dispatcher
│       └── db.py                    # Async SQLAlchemy / psycopg3 persistence
├── web/                             # React + TypeScript + Tailwind QA Console
│   └── src/
│       ├── api/                     # Typed REST client, TanStack Query hooks, WS client
│       ├── stores/                  # Zustand stores (playback cursor, live stream state)
│       ├── features/
│       │   ├── live-monitor/        # Browser mic capture, Hinglish call simulator, metrics
│       │   ├── call-studio/         # WaveSurfer.js player, region flags, synced transcript
│       │   ├── rubrics/             # Rubric editor + Human vs. AI calibration workflow
│       │   └── ops-console/         # API keys, webhook delivery logs, DLQ replay
│       └── demo/                    # Pre-baked Hinglish/English sample streams
├── migrations/                      # Versioned SQL migrations (golang-migrate)
├── benchmarks/                      # k6 WebSocket load tests & SQL EXPLAIN scripts
├── docker-compose.yml               # Local stack: gateway, worker, web, postgres, redis, minio
└── .github/workflows/ci-cd.yml      # Lint, race tests, pytest, k6 smoke, GHCR release
```

## 4. Backend Architecture

### 4.1 Go Concurrent Ingestion Gateway (`gateway/`)

The Go service is the single external entry point for both external telephony/SDK clients and the React console. Keeping all public APIs behind Go enforces uniform authentication, rate limiting, and auditability.

#### API Surface

| Protocol & Endpoint | Purpose | Key Mechanics |
| :--- | :--- | :--- |
| `POST /v1/calls` | Initialize a call session | Validates tenant API key, creates `calls` row (`status=ingesting`), returns `call_id` and WS stream token |
| `WS /v1/calls/{id}/stream` | Ingest live audio or transcript chunks | Upgrades connection, verifies stream token, streams chunks with sequence acks, triggers `call.completed` on EOF |
| `GET /v1/calls` | List & filter calls | Cursor pagination, filters by status, sentiment, rubric score, date range, and full-text query |
| `GET /v1/calls/{id}` | Fetch call detail bundle | Returns metadata, presigned audio URL, ordered `transcript_segments`, `qa_scorecard`, and `qa_overrides` |
| `POST /v1/calls/{id}/override` | Submit human QA calibration | Records reviewer score override + justification note, updates calibration delta |
| `GET/POST/PUT /v1/rubrics` | Manage tenant QA rubrics | Versioned JSONB rubric criteria with per-item weights and mandatory compliance flags |
| `GET /v1/ops/webhooks` | Inspect outbound deliveries | Lists HTTP status codes, latency, retry count, and signed payloads |
| `POST /v1/ops/webhooks/{id}/replay` | Re-dispatch webhook | Re-enqueues signed delivery job into Redis Streams |
| `GET /v1/ops/dlq` | Inspect failed AI jobs | Reads failed job metadata and error traces from `dlq_jobs` |
| `POST /v1/ops/dlq/{id}/retry` | Requeue dead-letter job | Resets retry counter and re-publishes event with original idempotency key |
| `GET /healthz, /readyz, /metrics` | Liveness, readiness, Prometheus | Checks Postgres `pgxpool` + Redis ping before accepting traffic |

#### Concurrency & WebSocket Lifecycle

Each WebSocket connection runs two isolated goroutines coordinated by a `context.Context`:

1. **Read Pump**: Reads binary audio frames (16kHz mono PCM/Opus) or JSON transcript chunks, enforces per-message size caps (64KB), validates monotonic `seq_id`, appends audio bytes to a buffered temp writer (flushed to MinIO/S3 as multipart segments), or buffers live transcript chunks for batched Postgres writes.
2. **Write Pump**: Owns the socket write lock exclusively, draining a bounded buffered channel (`cap=64`) to send sub-50ms JSON acknowledgments and 15-second ping heartbeats. If a slow client fills the channel, the gateway applies backpressure or closes with `1008 Policy Violation` to prevent memory leaks.

#### WebSocket Wire Protocol

```json
// Client -> Gateway (Transcript or Audio Metadata Frame)
{
  "type": "chunk",
  "seq_id": 42,
  "speaker": "customer",
  "start_ms": 18400,
  "end_ms": 21900,
  "text": "Bhaiya mera order abhi tak dispatch nahi hua, refund chahiye.",
  "is_final": true
}
```

```json
// Gateway -> Client (Immediate Ack, target under 50ms p95)
{
  "type": "ack",
  "seq_id": 42,
  "received_at_ms": 1796123456789
}
```

```json
// Client -> Gateway (End of Stream)
{
  "type": "end_stream",
  "total_chunks": 42,
  "duration_ms": 148000
}
```

#### Authentication & Per-Tenant Rate Limiting

- **API Keys**: Issued with a readable prefix (`cb_live_...`), stored in PostgreSQL strictly as a **SHA-256 hash**. Validated keys are cached in Redis with a 5-minute TTL to keep Postgres out of the hot auth path.
- **Rate Limiting**: Implemented via an atomic **Redis Lua sliding-window script** keyed by `rl:{tenant_id}:{endpoint_group}`. Returns standard `X-RateLimit-Limit`, `X-RateLimit-Remaining`, and `Retry-After` headers on `429 Too Many Requests`.

#### Transactional Outbox Pattern

When a stream closes (`end_stream`), the Go gateway executes a **single PostgreSQL transaction** that:

1. Updates `calls.status = 'queued'` and saves final `audio_object_key` + `duration_ms`.
2. Inserts an event row into `outbox_events` (`event_type = 'call.completed'`, `status = 'pending'`).

A lightweight Go background goroutine polls `outbox_events` every 250ms using `SELECT ... FOR UPDATE SKIP LOCKED`, publishes each event via `XADD` to Redis Streams, and marks the row `published`. This eliminates the dual-write failure mode where a database commit succeeds but a Redis publish crashes.

### 4.2 Event-Driven Async Queue (Redis Streams)

| Stream Name | Producer | Consumer Group | Purpose |
| :--- | :--- | :--- | :--- |
| `chatterbetter:calls:completed` | Go Outbox Relay | `qa-workers` | Triggers audio normalization, STT, and Auto-QA scoring |
| `chatterbetter:webhooks:outbound` | Python Worker / Go Replay API | `webhook-dispatchers` | Delivers HMAC-signed JSON payloads to tenant endpoints |
| `chatterbetter:calls:dlq` | Python Worker (after max retries) | Ops Console / Manual | Captures poison messages for inspection and one-click replay |

#### Reliability Semantics

- **Idempotency**: Every job carries `idempotency_key = "{call_id}:v{rubric_version}"`. Before running expensive STT/LLM inference, the worker checks PostgreSQL; if a completed scorecard already exists for that key, the worker acknowledges (`XACK`) and skips duplicate execution.
- **Stalled Worker Recovery**: A background janitor runs `XAUTOCLAIM` every 60 seconds to reclaim messages left unacknowledged in the Pending Entries List (PEL) for more than 120 seconds (e.g., if a worker container OOM-crashes mid-transcription).
- **Retry & Backoff**: Transient failures (LLM 429s, network timeouts) schedule retries with jittered exponential backoff (`2s`, `8s`, `32s`, `128s`). After 4 failed attempts, the worker writes full diagnostics to PostgreSQL (`dlq_jobs`), pushes a copy to `chatterbetter:calls:dlq`, updates `calls.status = 'failed'`, and `XACK`s the original entry.

```json
// Redis Stream Event Payload (chatterbetter:calls:completed)
{
  "event_id": "evt_01J9X...",
  "idempotency_key": "call_01J9W...:v3",
  "tenant_id": "ten_01J8A...",
  "call_id": "call_01J9W...",
  "rubric_id": "rub_01J8B...",
  "audio_object_key": "tenants/ten_01J8A/calls/call_01J9W.opus",
  "has_pre_transcript": false,
  "attempt": 1
}
```

### 4.3 Python FastAPI AI & Auto-QA Worker (`worker/`)

FastAPI serves two roles: hosting `/healthz` and `/metrics` for container orchestration, while running an `asyncio` background consumer pool connected to Redis Streams.

#### Processing Pipeline Stages

1. **Audio Normalization**: Downloads raw audio from MinIO/S3 and standardizes it via FFmpeg to 16kHz, 16-bit mono WAV so downstream speech models receive uniform input.
2. **Pluggable Hinglish/English STT Adapter**: Abstracted behind a Python `Transcriber` protocol returning timestamped `Segment(speaker, start_ms, end_ms, text, confidence)`:
   - `FasterWhisperTranscriber` (default for local dev and CI; zero external API cost, supports word timestamps).
   - `SarvamTranscriber` (optional production adapter tailored for Indian 8kHz telephony Hinglish code-switching).
   - *Passthrough Mode*: If the call was streamed as text chunks (`has_pre_transcript: true`), STT is bypassed and existing segments are loaded directly.
3. **Deterministic Acoustic & Conversation Metrics**: Computes exact `agent_talk_ms`, `customer_talk_ms`, `talk_to_listen_ratio`, `interruption_count`, and `longest_monologue_ms` directly from segment timestamps before invoking any LLM—preventing hallucinated math.
4. **LLM Auto-QA Rubric Grader**: Loads the tenant's active `qa_rubrics` definition and passes the timestamped transcript plus rubric criteria to an LLM using strict structured JSON output (validated with Pydantic v2). Every flagged compliance miss, objection, or sentiment drop **must cite exact `start_ms` and `end_ms` bounds** so the frontend waveform can highlight it.
5. **Signed Webhook Dispatch**: Persists the scorecard in PostgreSQL and emits an outbound webhook event signed with **HMAC-SHA256**:
   - `X-ChatterBetter-Timestamp: <unix_seconds>`
   - `X-ChatterBetter-Signature: t=<unix_seconds>,v1=<hex_hmac_sha256(secret, timestamp + "." + raw_body)>`

#### Structured Auto-QA Scorecard Schema

```json
{
  "overall_score": 78,
  "sentiment": {
    "overall": "mixed",
    "trajectory": "negative_to_neutral",
    "arc_points": [
      { "time_ms": 15000, "score": -0.65 },
      { "time_ms": 92000, "score": 0.20 }
    ]
  },
  "summary": "Customer escalated a delayed delivery and requested a refund; agent verified order ID and initiated priority refund.",
  "criteria_results": [
    {
      "criterion_id": "verify_identity",
      "label": "Verified customer phone or order ID",
      "passed": true,
      "score": 25,
      "max_score": 25,
      "evidence_start_ms": 24100,
      "evidence_end_ms": 29500,
      "rationale": "Agent asked for and confirmed order #CB-8841."
    },
    {
      "criterion_id": "sla_disclosure",
      "label": "Stated refund timeline clearly",
      "passed": false,
      "score": 0,
      "max_score": 20,
      "evidence_start_ms": 78000,
      "evidence_end_ms": 84200,
      "rationale": "Agent promised 'soon' without stating the 3-5 business day policy."
    }
  ],
  "flags": [
    {
      "type": "objection",
      "label": "Refund Escalation",
      "severity": "high",
      "start_ms": 18400,
      "end_ms": 21900
    },
    {
      "type": "compliance_miss",
      "label": "Missing SLA Timeline",
      "severity": "medium",
      "start_ms": 78000,
      "end_ms": 84200
    }
  ]
}
```

### 4.4 PostgreSQL Data Architecture & Query Optimization

Every tenant-owned table includes `tenant_id UUID NOT NULL` and enforces tenant scoping in all repository queries.

#### Core Relational Schema

- `tenants (id, name, plan_tier, rate_limit_rpm, created_at)`
- `api_keys (id, tenant_id, key_prefix, key_hash UNIQUE, revoked_at, created_at)`
- `qa_rubrics (id, tenant_id, name, version, criteria_json JSONB, is_active, created_at)`
- `calls (id, tenant_id, external_ref, agent_name, language, status, audio_object_key, duration_ms, talk_ratio, overall_score, created_at, completed_at)`
- `transcript_segments (id, call_id, tenant_id, seq_id, speaker, start_ms, end_ms, text, tsv TSVECTOR GENERATED ALWAYS AS (...) STORED)`
- `qa_scorecards (id, call_id UNIQUE, tenant_id, rubric_id, idempotency_key UNIQUE, overall_score, sentiment, summary, findings_json JSONB, model_name, processing_ms, created_at)`
- `qa_overrides (id, scorecard_id, tenant_id, reviewer_name, criterion_id, ai_score, human_score, note, created_at)`
- `outbox_events (id, aggregate_id, event_type, payload JSONB, status, created_at, published_at)`
- `webhook_endpoints (id, tenant_id, url, signing_secret, is_active, created_at)`
- `webhook_deliveries (id, tenant_id, endpoint_id, call_id, event_type, payload JSONB, http_status, latency_ms, attempt, status, created_at)`
- `dlq_jobs (id, tenant_id, call_id, stream_message_id, payload JSONB, error_message, attempts, resolved_at, created_at)`

#### Indexing & `EXPLAIN ANALYZE` Strategy

| Index Definition | Target Query Pattern | Optimization Benefit |
| :--- | :--- | :--- |
| `idx_calls_tenant_created` on `calls (tenant_id, created_at DESC, id DESC)` | Paginated dashboard call feed | Enables Index-Only Scan for keyset pagination with zero `OFFSET` |
| `idx_calls_tenant_status_score` on `calls (tenant_id, status, overall_score)` | Filtering low-scoring or failed calls | Eliminates sequential scans on multi-tenant dashboards |
| `idx_segments_call_seq` on `transcript_segments (call_id, seq_id)` | Rendering ordered call transcripts | Clustered sequential read per call |
| `idx_segments_tsv_gin` using `GIN (tsv)` on `transcript_segments` | Searching exact Hinglish/English keywords ("refund", "late fee") | Fast inverted-index search across millions of utterances |
| `idx_scorecards_findings_gin` using `GIN (findings_json jsonb_path_ops)` | Filtering calls containing specific flags (e.g., `compliance_miss`) | Indexed JSONB containment (`@>`) lookups |
| `idx_outbox_pending` on `outbox_events (created_at) WHERE status = 'pending'` | Go outbox poller every 250ms | Partial index stays tiny (only unpublished rows), avoiding table bloat |

## 5. Frontend Architecture (`web/`)

The frontend is a focused single-page application built with **React 18, TypeScript, Vite, and Tailwind CSS**. Every view directly exposes a backend capability so users can experience real-time streaming, AI inspection, human calibration, and operational reliability in one workflow.

### 5.1 State Management & Data Fetching Architecture

| State Category | Tool / Pattern | Responsibility |
| :--- | :--- | :--- |
| **Server State** | TanStack Query (React Query) | Caching calls, scorecards, rubrics, webhook logs, and DLQ lists; optimistic updates on human score overrides; automatic polling while `call.status` is `queued` or `processing` |
| **Ephemeral Real-Time State** | Zustand | Active audio playback timestamp (`currentTimeMs`), highlighted region ID, active WebSocket connection status, live ack latency ring buffer |
| **Audio Engine Ref** | `@wavesurfer/react + RegionsPlugin` | Direct imperative audio decoding, waveform canvas rendering, region overlay painting, and millisecond-accurate seeking without triggering React re-renders on every frame |
| **Form State** | React Hook Form + Zod | Rubric builder validation (ensuring criterion weights sum to 100) and webhook endpoint configuration |

### 5.2 Core Product Views

#### View 1: Live Call Simulator & Stream Monitor (`/live`)

Solves the cold-start problem of a backend-only voice project by letting anyone generate live traffic directly from the browser:

- **Dual Input Modes**:
  - *Microphone Stream*: Captures browser audio via Web Audio API (`AudioWorklet` downsampling to 16kHz PCM) and streams frames over `WS /v1/calls/{id}/stream`.
  - *1-Click Hinglish/English Call Simulator*: Replays pre-baked realistic contact-center dialogues (e.g., an e-commerce refund escalation or fintech KYC verification) chunk-by-chunk over WebSockets at `1x` or `3x` speed.
- **Live Telemetry Strip**: Displays WebSocket connection state, rolling p50/p95 chunk ack latency (calculated client-side from send time to ack frame receipt), active tenant rate-limit remaining quota, and live streaming transcript turns.
- **Post-Call Transition**: Clicking **End Call** sends `end_stream`, watches the call status transition `ingesting -> queued -> processing -> completed`, and deep-links straight into the Call Studio.

#### View 2: Waveform & Synced Transcript Studio (`/calls/:id`)

The primary workspace for QA analysts reviewing scored calls:

- **Interactive Audio Waveform (`wavesurfer.js`)**: Fetches audio via a short-lived presigned MinIO/S3 URL and overlays translucent color-coded `RegionsPlugin` blocks directly from `qa_scorecards.findings_json.flags`:
  - Red regions: Compliance misses
  - Amber regions: Customer objections
  - Blue regions: High-value coaching moments
- **Bidirectional Time Synchronization**:
  - Playing audio auto-highlights and scrolls to the active utterance in the **Diarized Transcript Pane**.
  - Clicking any transcript utterance or any Auto-QA scorecard item seeks the waveform immediately to `start_ms` and begins playback.
- **Analytics Sidebar**: Displays Agent vs. Customer talk-to-listen ratio bar, sentiment arc mini-chart, structured call summary, and criterion-by-criterion pass/fail breakdown.

#### View 3: Custom Rubric Builder & Human Calibration (`/rubrics` & inline in Studio)

Turns ChatterBetter from a static LLM demo into an iterative quality system:

- **Rubric Editor**: Create, edit, and version tenant QA rubrics (criterion name, description, weight, mandatory compliance flag). Saving publishes a new immutable rubric version so historical scorecards remain tied to the exact criteria used at scoring time.
- **Human Calibration Panel**: Inside any call's scorecard, a reviewer can override an AI score on a specific criterion and attach a short calibration note. The dashboard tracks **AI-vs-Human Agreement Rate (%)** and average score drift per rubric version.

#### View 4: Developer Ops & Replay Console (`/ops`)

Makes backend resilience visible and testable:

- **API Key Manager**: Create and revoke tenant keys (showing full secret once on creation) with live rate-limit usage indicators.
- **Webhook Delivery Inspector**: Lists recent outbound webhook deliveries with status badge (`200`, `500`, `timeout`), latency, signed headers (`X-ChatterBetter-Signature`), raw JSON payload, and a **Replay** button.
- **Dead-Letter Queue (DLQ) Inspector**: Lists jobs that exhausted Python worker retries alongside the exact error trace and a **Retry Job** action that pushes the event back onto Redis Streams.

### 5.3 1-Click Demo Mode

On initial boot (controlled via `SEED_DEMO_DATA=true`), a Go seeding routine populates a sandbox tenant with:

- 3 completed calls (1 Hinglish e-commerce escalation, 1 English SaaS billing inquiry, 1 fintech compliance call with a flagged miss) complete with audio files in MinIO, diarized transcripts, and populated scorecards.
- 1 sample failed job in `dlq_jobs` and 2 webhook delivery records (1 succeeded, 1 failed) so the Ops Console is immediately demonstrable.
- A **Demo Banner** in the React UI offering one-click login into the sandbox tenant and a button to launch a live simulated stream.

## 6. End-to-End Request & Event Flows

### Flow A: Real-Time Call Ingestion to Auto-QA Completion

1. **Session Start**: React Simulator (or external client) calls `POST /v1/calls` with `Authorization: Bearer cb_live_...`. Go gateway validates the hashed key via Redis cache, checks rate limits, inserts `calls` row (`status=ingesting`), and returns `call_id` + short-lived WS token.
2. **Live Streaming**: Client connects to `WS /v1/calls/{id}/stream`. Every chunk is validated, buffered, and acknowledged in under 50ms p95.
3. **Commit & Outbox**: On `end_stream`, Go uploads the finalized audio blob to MinIO/S3, then runs a single PostgreSQL transaction setting `calls.status = 'queued'` and inserting `call.completed` into `outbox_events`.
4. **Async Dispatch**: Go Outbox Relay polls pending rows and publishes to Redis Stream `chatterbetter:calls:completed`.
5. **AI Evaluation**: Python FastAPI worker consumes via `XREADGROUP`, verifies idempotency key, normalizes audio via FFmpeg, runs pluggable STT (if needed), computes talk-to-listen metrics, runs the LLM rubric grader, and persists `transcript_segments` + `qa_scorecards` (`calls.status = 'completed'`).
6. **Notification & UI Refresh**: Worker queues a signed webhook delivery for the tenant; meanwhile, React TanStack Query detects `status=completed` and unlocks the interactive Waveform Studio.

### Flow B: Human Calibration & Webhook Replay

1. **Human Override**: QA reviewer disagrees with the AI on `sla_disclosure` inside the Call Studio and submits `POST /v1/calls/{id}/override`.
2. **Persistence**: Go gateway validates tenant ownership, inserts a `qa_overrides` record, recalculates calibrated call score, and returns the updated scorecard.
3. **Replay**: In the Ops Console, the user clicks **Replay** on a failed webhook or **Retry** on a DLQ item; Go re-enqueues the job onto the corresponding Redis Stream and logs a new delivery attempt.

## 7. Security & Multi-Tenancy Boundaries

- **Strict Tenant Isolation**: Every database repository method requires `tenantID` as its first parameter; queries always filter `WHERE id = $1 AND tenant_id = $2` so knowing another tenant's UUID cannot leak data (prevents IDOR).
- **Credential Hygiene**: API keys are stored only as SHA-256 digests; webhook signing secrets are masked in `GET` responses after initial creation.
- **Media Access Control**: Audio buckets in MinIO/S3 remain completely private. The Go gateway generates time-limited (15-minute) presigned `GET` URLs only after verifying tenant ownership of `call_id`.
- **Webhook Replay Protection**: Outbound webhooks include a Unix timestamp inside the HMAC signature payload so receiving tenants can reject requests older than 5 minutes.
- **Input & Payload Guardrails**: WebSocket frames enforce strict byte limits and connection idle timeouts; LLM outputs are strictly validated against Pydantic schemas before database writes to block malformed JSON injection.

## 8. Observability, Benchmarking & CI/CD Pipeline

### Observability

- **Structured Logging**: JSON logs with propagated `request_id`, `tenant_id`, and `call_id` using Go's `log/slog` and Python's `structlog`.
- **Prometheus Metrics (`/metrics`)**:
  - **Go Gateway**: `chatterbetter_ws_active_streams`, `chatterbetter_ws_ack_latency_ms` (histogram), `chatterbetter_rate_limit_rejections_total`, `chatterbetter_outbox_lag_seconds`.
  - **Python Worker**: `chatterbetter_qa_job_duration_seconds` (split by STT vs. LLM), `chatterbetter_dlq_routed_total`, `chatterbetter_webhook_delivery_total{status}`.

### Benchmarking & Query Verification (`benchmarks/`)

- **WebSocket Concurrency Benchmark (k6)**: Ramps to 500+ virtual users maintaining concurrent WebSocket streams sending 1 chunk/second for 60 seconds, asserting `ws_connecting` p95 under 100ms, chunk ack p95 under 50ms, and zero dropped acks.
- **PostgreSQL Query Regression**: Automated SQL script seeding 100k synthetic calls and 1M transcript segments, running `EXPLAIN (ANALYZE, BUFFERS)` on the top 5 hot queries to verify index scans rather than sequential scans.

### GitHub Actions CI/CD Pipeline (`.github/workflows/ci-cd.yml`)

| Pipeline Stage | Trigger | Automated Checks & Actions |
| :--- | :--- | :--- |
| **1. Static & Lint** | Every PR | `golangci-lint`, `go vet`, `sqlc verify`, `ruff + mypy` (Python), `tsc --noEmit + eslint` (React) |
| **2. Unit & Real-DB Integration** | Every PR | `go test -race ./...` using `testcontainers-go` (real Postgres 17 + Redis 7 + migrations); `pytest` with mocked STT/LLM fixtures and real Pydantic schema validation; `vitest` for React hooks |
| **3. Contract & Smoke Load** | PR to `main` | Boots full `docker-compose.yml`, runs a 30-second k6 WebSocket smoke test (50 concurrent streams), and verifies an end-to-end call reaches `completed` with a valid scorecard |
| **4. Security & Container Build** | Merge to `main` | `govulncheck`, Trivy image scan, multi-stage Docker builds (`CGO_ENABLED=0` distroless Go image, slim Python image, Nginx static React bundle) pushed to GHCR tagged by Git SHA |
| **5. Pre-Deploy Migration & Rollout** | Merge to `main` | Runs `golang-migrate` up as a gated pre-deploy job, rolls out new images, and verifies `/readyz` before switching traffic |

## 9. Key Architectural Decisions (ADRs)

| Decision | Chosen Approach | Alternative Rejected | Rationale |
| :--- | :--- | :--- | :--- |
| **Async Broker** | Redis Streams | Apache Kafka | Redis is already required for per-tenant rate limiting and API key caching; Redis Streams provides consumer groups, PEL recovery, and DLQ semantics with a fraction of Kafka's operational overhead |
| **DB-to-Queue Consistency** | Transactional Outbox in Postgres | Direct `XADD` after SQL commit | Eliminates silent job loss if the Go process crashes between committing `calls.status` and publishing to Redis |
| **Service Language Split** | Go Gateway + Python AI Worker | All-Go or All-Python | Go excels at high-concurrency WebSockets with low memory overhead; Python gives first-class access to Faster-Whisper, Sarvam SDKs, Pydantic, and LLM tooling |
| **Audio Storage** | MinIO / S3 + Presigned URLs | PostgreSQL `BYTEA` | Keeps PostgreSQL lean, backups fast, and allows `wavesurfer.js` to stream audio directly via HTTP Range requests without taxing the Go API |
| **Rubric Schema Storage** | Normalized Core + JSONB Criteria/Findings | Fully rigid relational EAV tables | Tenants customize arbitrary QA checklists; JSONB with GIN indexes supports flexible rubrics while core metadata (`overall_score`, `status`, `tenant_id`) stays strictly typed and indexed |
