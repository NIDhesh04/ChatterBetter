# ChatterBetter — Stage-2 Wire Contracts

> **Branding Alignment Note:** All service identifiers, stream names, API key prefixes (`cb_live_...`), and webhook headers (`X-ChatterBetter-*`) in this document match [ARCHITECTURE.md](./ARCHITECTURE.md) for **ChatterBetter**.
>
> **Scope:** This file freezes every wire contract across `gateway/` (Go), `worker/` (Python FastAPI), and `web/` (React + TypeScript + WaveSurfer.js) alongside [migrations/001_init.sql](./migrations/001_init.sql) so backend and frontend teams can implement independently with zero integration mismatches.

---

## 1. Complete REST API Specification

### 1.1 Global Conventions

- **Base URL Prefix:** `/v1` (except Kubernetes/container probes `/healthz`, `/readyz`, `/metrics`).
- **Content Type:** `application/json; charset=utf-8` for all request and response bodies.
- **Timestamps & IDs:** ISO-8601 UTC strings (`2026-12-01T10:15:30.123Z`) for timestamps; UUID v4 strings (`"550e8400-e29b-41d4-a716-446655440000"`) for all entity IDs.
- **Authentication Header:** All `/v1/*` endpoints (except `POST /v1/demo/session`) require:
  - `Authorization: Bearer cb_live_<secret>`
- **Request Tracing:** Clients may send `X-Request-Id: <uuid>`; if omitted, the Go gateway generates one and always echoes `X-Request-Id` on every response (including errors).
- **Rate-Limit Response Headers:** Returned on all authenticated `/v1/*` responses:
  - `X-RateLimit-Limit`: Tenant's configured `rate_limit_rpm`
  - `X-RateLimit-Remaining`: Remaining requests in the current 60s sliding window
  - `X-RateLimit-Reset`: Unix epoch seconds when the current window resets
  - `Retry-After`: Seconds until retry (only on HTTP `429`)

### 1.2 Uniform Error Envelope

Every `4xx` and `5xx` HTTP response from `gateway/` MUST use this exact JSON envelope:

```json
{
  "error": {
    "code": "VALIDATION_ERROR",
    "message": "criteria weights must sum to exactly 100 (got 95)",
    "request_id": "9b1deb4d-3b7d-4bad-9bdd-2b0d7b3dcb6d"
  }
}
```

| HTTP Status | Canonical `error.code` | When Returned |
| :--- | :--- | :--- |
| `400` | `VALIDATION_ERROR` | Malformed JSON, invalid UUID, invalid query filter, rubric weights != 100 |
| `401` | `UNAUTHORIZED` | Missing, malformed, revoked, or unknown `cb_live_...` API key / stream token |
| `403` | `FORBIDDEN` | Authenticated tenant lacks access or `DEMO_MODE_DISABLED` (`POST /v1/demo/session` when `SEED_DEMO_DATA!=true`) |
| `404` | `NOT_FOUND` | Resource ID does not exist or belongs to another `tenant_id` (prevents IDOR enumeration) |
| `409` | `CONFLICT` | Duplicate rubric version/name or invalid call state transition |
| `413` | `PAYLOAD_TOO_LARGE` | Request body exceeds gateway limit (1 MB for REST JSON) |
| `429` | `RATE_LIMIT_EXCEEDED` | Redis Lua sliding-window limit exceeded for `rl:{tenant_id}:{endpoint_group}` |
| `500` | `INTERNAL_ERROR` | Unhandled server or persistence error |
| `503` | `SERVICE_UNAVAILABLE` | Postgres or Redis dependency unavailable (`/readyz` or outbox/stream enqueue failure) |

*(Note: When `SEED_DEMO_DATA` is `false`, `POST /v1/demo/session` returns HTTP `403` with `code: "DEMO_MODE_DISABLED"`.)*

### 1.3 Cursor Pagination Shape

All list endpoints (`GET /v1/calls`, `GET /v1/ops/webhooks`, `GET /v1/ops/dlq`) use keyset cursor pagination backed by `(created_at DESC, id DESC)`:

- **Cursor Encoding:** Base64url-encoded UTF-8 string `"<iso8601_created_at>|<uuid>"` (opaque to clients).
- **Response Envelope:**

```json
{
  "items": [],
  "next_cursor": "MjAyNi0xMi0wMVQxMDoxNTozMC4xMjNa|550e8400-e29b-41d4-a716-446655440000",
  "has_more": true
}
```

---

### 1.4 Calls Endpoints

#### `POST /v1/calls` — Initialize a Call Session

Creates a `calls` row with `status = 'ingesting'` and issues a short-lived signed WebSocket stream token (TTL: 15 minutes).

- **Headers:** `Authorization: Bearer cb_live_...`, `Content-Type: application/json`
- **Request Body:**

```json
{
  "external_ref": "CRM-TICKET-9921",
  "agent_name": "Aarav Sharma",
  "language": "hi-en",
  "mode": "audio_pcm",
  "rubric_id": "6f9619ff-8b86-d011-b42d-00c04fc964ff"
}
```

  - `external_ref` (`string | null`, optional): Caller/CRM correlation ID.
  - `agent_name` (`string`, optional, default `"Unknown Agent"`).
  - `language` (`"en" | "en-IN" | "hi-en" | "hi"`, optional, default `"en-IN"`).
  - `mode` (`"audio_pcm" | "transcript_chunks"`, optional, default `"audio_pcm"`): Determines `has_pre_transcript` (`false` for `audio_pcm`, `true` for `transcript_chunks`).
  - `rubric_id` (`string | null`, optional): UUID of a tenant rubric; if omitted, uses the tenant's latest active rubric.

- **Response (`201 Created`):**

```json
{
  "call_id": "3fa85f64-5717-4562-b3fc-2c963f66afa6",
  "tenant_id": "11111111-2222-3333-4444-555555555555",
  "status": "ingesting",
  "language": "hi-en",
  "mode": "audio_pcm",
  "rubric_id": "6f9619ff-8b86-d011-b42d-00c04fc964ff",
  "ws_url": "wss://api.chatterbetter.local/v1/calls/3fa85f64-5717-4562-b3fc-2c963f66afa6/stream?token=st_eyJ...",
  "stream_token": "st_eyJ...",
  "stream_token_expires_at": "2026-12-01T10:30:30.000Z",
  "created_at": "2026-12-01T10:15:30.000Z"
}
```

- **Errors:** `400 VALIDATION_ERROR`, `401 UNAUTHORIZED`, `404 NOT_FOUND` (if explicit `rubric_id` not owned by tenant), `429 RATE_LIMIT_EXCEEDED`.

---

#### `GET /v1/calls` — List & Filter Calls

- **Headers:** `Authorization: Bearer cb_live_...`
- **Query Parameters:**
  - `cursor` (`string`, optional): Opaque pagination cursor from previous response.
  - `limit` (`integer`, optional, default `20`, min `1`, max `100`).
  - `status` (`"ingesting" | "queued" | "processing" | "completed" | "failed"`, optional).
  - `sentiment` (`"positive" | "neutral" | "mixed" | "negative"`, optional).
  - `min_score` (`number`, optional, `0..100`).
  - `max_score` (`number`, optional, `0..100`).
  - `flag_type` (`"compliance_miss" | "objection" | "coaching_moment"`, optional): Uses `idx_scorecards_findings_gin` (`findings_json @> '{"flags":[{"type":"..."}]}'`).
  - `from` (`string`, optional): ISO-8601 UTC start timestamp on `calls.created_at`.
  - `to` (`string`, optional): ISO-8601 UTC end timestamp on `calls.created_at`.
  - `q` (`string`, optional): Full-text search on `transcript_segments.tsv` (`websearch_to_tsquery('simple', q)`).
- **Response (`200 OK`):**

```json
{
  "items": [
    {
      "id": "3fa85f64-5717-4562-b3fc-2c963f66afa6",
      "tenant_id": "11111111-2222-3333-4444-555555555555",
      "external_ref": "CRM-TICKET-9921",
      "agent_name": "Aarav Sharma",
      "language": "hi-en",
      "status": "completed",
      "duration_ms": 148000,
      "talk_ratio": 0.44,
      "overall_score": 78.0,
      "sentiment": "mixed",
      "flag_counts": {
        "compliance_miss": 1,
        "objection": 1,
        "coaching_moment": 0
      },
      "created_at": "2026-12-01T10:15:30.000Z",
      "completed_at": "2026-12-01T10:18:05.000Z"
    }
  ],
  "next_cursor": null,
  "has_more": false
}
```

- **Errors:** `400 VALIDATION_ERROR`, `401 UNAUTHORIZED`, `429 RATE_LIMIT_EXCEEDED`.

---

#### `GET /v1/calls/{id}` — Fetch Call Detail Bundle

Returns full call metadata, a 15-minute presigned MinIO/S3 `GET` URL (if `audio_object_key` is present), ordered transcript segments, structured AI scorecard, human overrides, and calibrated score.

- **Headers:** `Authorization: Bearer cb_live_...`
- **Response (`200 OK`):**

```json
{
  "call": {
    "id": "3fa85f64-5717-4562-b3fc-2c963f66afa6",
    "tenant_id": "11111111-2222-3333-4444-555555555555",
    "external_ref": "CRM-TICKET-9921",
    "agent_name": "Aarav Sharma",
    "language": "hi-en",
    "status": "completed",
    "audio_object_key": "tenants/11111111-2222-3333-4444-555555555555/calls/3fa85f64-5717-4562-b3fc-2c963f66afa6.wav",
    "duration_ms": 148000,
    "talk_ratio": 0.44,
    "overall_score": 78.0,
    "created_at": "2026-12-01T10:15:30.000Z",
    "completed_at": "2026-12-01T10:18:05.000Z"
  },
  "audio_url": "http://localhost:9000/chatterbetter-audio/tenants/...?X-Amz-Expires=900&...",
  "audio_url_expires_at": "2026-12-01T10:35:00.000Z",
  "segments": [
    {
      "id": "7c9e6679-7425-40de-944b-e07fc1f90ae7",
      "call_id": "3fa85f64-5717-4562-b3fc-2c963f66afa6",
      "seq_id": 1,
      "speaker": "customer",
      "start_ms": 18400,
      "end_ms": 21900,
      "text": "Bhaiya mera order abhi tak dispatch nahi hua, refund chahiye.",
      "confidence": 0.94
    }
  ],
  "scorecard": {
    "id": "8f14e45f-ceea-467a-a822-2b3d1e2f3a4b",
    "call_id": "3fa85f64-5717-4562-b3fc-2c963f66afa6",
    "rubric_id": "6f9619ff-8b86-d011-b42d-00c04fc964ff",
    "idempotency_key": "3fa85f64-5717-4562-b3fc-2c963f66afa6:v1",
    "overall_score": 78.0,
    "sentiment": "mixed",
    "summary": "Customer escalated a delayed delivery and requested a refund; agent verified order ID and initiated priority refund.",
    "findings_json": {
      "overall_score": 78,
      "sentiment": {
        "overall": "mixed",
        "trajectory": "negative_to_neutral",
        "arc_points": [
          { "time_ms": 15000, "score": -0.65 },
          { "time_ms": 92000, "score": 0.2 }
        ]
      },
      "summary": "Customer escalated a delayed delivery and requested a refund; agent verified order ID and initiated priority refund.",
      "metrics": {
        "agent_talk_ms": 58080,
        "customer_talk_ms": 73920,
        "talk_to_listen_ratio": 0.44,
        "interruption_count": 2,
        "longest_monologue_ms": 19500
      },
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
    },
    "model_name": "gpt-4o-mini",
    "processing_ms": 2340,
    "created_at": "2026-12-01T10:18:05.000Z"
  },
  "overrides": [
    {
      "id": "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d",
      "scorecard_id": "8f14e45f-ceea-467a-a822-2b3d1e2f3a4b",
      "reviewer_name": "Priya Nair",
      "criterion_id": "sla_disclosure",
      "ai_score": 0,
      "human_score": 15,
      "note": "Agent mentioned 3-5 business days later at 01:42.",
      "created_at": "2026-12-01T10:25:00.000Z"
    }
  ],
  "calibrated_score": 93.0
}
```

- *Note:* When `status` is `'ingesting'`, `'queued'`, or `'processing'`, `scorecard` and `calibrated_score` are `null`, `overrides` is `[]`, and `audio_url` is `null` until uploaded.
- **Errors:** `401 UNAUTHORIZED`, `404 NOT_FOUND`, `429 RATE_LIMIT_EXCEEDED`.

---

#### `POST /v1/calls/{id}/override` — Submit Human QA Calibration

Records a human override for a criterion in `qa_scorecards.findings_json.criteria_results`, recalculates `calls.overall_score` (preserving `qa_scorecards.overall_score` as the immutable AI baseline, or returning both), and updates tenant calibration metrics.

- **Headers:** `Authorization: Bearer cb_live_...`, `Content-Type: application/json`
- **Request Body:**

```json
{
  "reviewer_name": "Priya Nair",
  "criterion_id": "sla_disclosure",
  "human_score": 15,
  "note": "Agent mentioned 3-5 business days later at 01:42."
}
```

- **Validation Rules:**
  - Call must exist for tenant and have a `qa_scorecards` row (`409 CONFLICT` if not yet scored).
  - `criterion_id` must match an item in `scorecard.findings_json.criteria_results` (`400 VALIDATION_ERROR` otherwise).
  - `0 <= human_score <= criterion.max_score`.

- **Response (`201 Created`):**

```json
{
  "override": {
    "id": "a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d",
    "scorecard_id": "8f14e45f-ceea-467a-a822-2b3d1e2f3a4b",
    "reviewer_name": "Priya Nair",
    "criterion_id": "sla_disclosure",
    "ai_score": 0,
    "human_score": 15,
    "note": "Agent mentioned 3-5 business days later at 01:42.",
    "created_at": "2026-12-01T10:25:00.000Z"
  },
  "ai_overall_score": 78.0,
  "calibrated_score": 93.0,
  "calibration_delta": 15.0,
  "agreement_rate_pct": 85.0
}
```

- **Errors:** `400 VALIDATION_ERROR`, `401 UNAUTHORIZED`, `404 NOT_FOUND`, `409 CONFLICT`, `429 RATE_LIMIT_EXCEEDED`.

---

### 1.5 Rubrics Endpoints

#### `GET /v1/rubrics` — List Tenant QA Rubrics & Calibration Stats

- **Headers:** `Authorization: Bearer cb_live_...`
- **Query Parameters:**
  - `include_inactive` (`boolean`, optional, default `false`)
  - `name` (`string`, optional): Filter by rubric name.
- **Response (`200 OK`):**

```json
{
  "items": [
    {
      "id": "6f9619ff-8b86-d011-b42d-00c04fc964ff",
      "tenant_id": "11111111-2222-3333-4444-555555555555",
      "name": "India E-Commerce Support QA",
      "version": 1,
      "is_active": true,
      "criteria": [
        {
          "criterion_id": "verify_identity",
          "label": "Verified customer phone or order ID",
          "description": "Agent confirms customer order ID or registered phone before sharing account details.",
          "weight": 25,
          "mandatory_compliance": true
        },
        {
          "criterion_id": "empathy_deescalation",
          "label": "Acknowledged frustration empathetically",
          "description": "Agent uses calm, respectful Hinglish/English phrasing and acknowledges delay.",
          "weight": 30,
          "mandatory_compliance": false
        },
        {
          "criterion_id": "sla_disclosure",
          "label": "Stated refund timeline clearly",
          "description": "Agent explicitly states the 3-5 business day refund SLA.",
          "weight": 20,
          "mandatory_compliance": true
        },
        {
          "criterion_id": "resolution_closure",
          "label": "Confirmed next steps and ticket closure",
          "description": "Agent summarizes action taken and asks if anything else is needed.",
          "weight": 25,
          "mandatory_compliance": false
        }
      ],
      "calibration_stats": {
        "scored_calls": 14,
        "override_count": 2,
        "ai_vs_human_agreement_rate_pct": 85.7,
        "avg_score_drift": 4.5
      },
      "created_at": "2026-12-01T09:00:00.000Z"
    }
  ]
}
```

#### `POST /v1/rubrics` — Create New Rubric (Version 1)

- **Headers:** `Authorization: Bearer cb_live_...`, `Content-Type: application/json`
- **Request Body:**

```json
{
  "name": "Fintech KYC Verification QA",
  "is_active": true,
  "criteria": [
    {
      "criterion_id": "consent_disclosure",
      "label": "Obtained recording & KYC consent",
      "description": "Agent states call recording notice before asking for PAN/Aadhaar.",
      "weight": 40,
      "mandatory_compliance": true
    },
    {
      "criterion_id": "otp_never_asked",
      "label": "Never asked for customer OTP or PIN",
      "description": "Agent does not request sensitive OTP/PIN verbally.",
      "weight": 60,
      "mandatory_compliance": true
    }
  ]
}
```

- **Validation:** `criteria` non-empty; every `criterion_id` unique within rubric; `sum(criteria[].weight) === 100`.
- **Response (`201 Created`):** Same shape as a single item from `GET /v1/rubrics`.
- **Errors:** `400 VALIDATION_ERROR`, `401 UNAUTHORIZED`, `409 CONFLICT` (if rubric `name` already exists — use `PUT /v1/rubrics/{id}` to publish a new version), `429 RATE_LIMIT_EXCEEDED`.

#### `PUT /v1/rubrics/{id}` — Publish New Immutable Rubric Version

Publishes `version = previous_version + 1` as a new row in `qa_rubrics` (setting the prior version's `is_active = false`) so historical scorecards stay bound to the exact rubric version used at scoring time. *(Go gateway may also alias `PUT /v1/rubrics` with `rubric_id` in body to the same handler, with `PUT /v1/rubrics/{id}` as the canonical endpoint.)*

- **Headers:** `Authorization: Bearer cb_live_...`, `Content-Type: application/json`
- **Request Body:** Same `criteria` array (and optional `name`) as `POST /v1/rubrics`.
- **Response (`200 OK`):** Newly created immutable rubric version object (`version: N + 1`, `is_active: true`).
- **Errors:** `400 VALIDATION_ERROR`, `401 UNAUTHORIZED`, `404 NOT_FOUND`, `429 RATE_LIMIT_EXCEEDED`.

---

### 1.6 Ops — API Keys Endpoints

#### `GET /v1/ops/api-keys` — List Tenant API Keys & Rate-Limit Quota

- **Headers:** `Authorization: Bearer cb_live_...`
- **Response (`200 OK`):**

```json
{
  "items": [
    {
      "id": "2c5ea4c0-4067-11e9-8bad-9b1deb4d3b7d",
      "name": "Production Telephony Gateway",
      "key_prefix": "cb_live_9f3a",
      "revoked_at": null,
      "created_at": "2026-12-01T08:00:00.000Z"
    }
  ],
  "rate_limit": {
    "limit_rpm": 120,
    "remaining_rpm": 114,
    "reset_at": "2026-12-01T10:16:30.000Z"
  }
}
```

#### `POST /v1/ops/api-keys` — Create Tenant API Key

Returns the full plaintext `secret` (`cb_live_...`) **once** on creation; only its `key_prefix` and SHA-256 `key_hash` are persisted.

- **Headers:** `Authorization: Bearer cb_live_...`, `Content-Type: application/json`
- **Request Body:**

```json
{
  "name": "Staging Simulator Key"
}
```

- **Response (`201 Created`):**

```json
{
  "id": "4f8b2d10-1a2b-4c3d-9e8f-112233445566",
  "name": "Staging Simulator Key",
  "key_prefix": "cb_live_7c1e",
  "secret": "cb_live_7c1e9a0b4f2d8e3a1c5b6d7e8f9a0b1c2d3e4f5a",
  "revoked_at": null,
  "created_at": "2026-12-01T10:20:00.000Z"
}
```

#### `DELETE /v1/ops/api-keys/{id}` — Revoke API Key

Sets `revoked_at = now()` in PostgreSQL and deletes the cached entry from Redis.

- **Headers:** `Authorization: Bearer cb_live_...`
- **Response (`204 No Content`)**
- **Errors:** `401 UNAUTHORIZED`, `404 NOT_FOUND`, `429 RATE_LIMIT_EXCEEDED`.

---

### 1.7 Ops — Webhook Endpoints & Delivery Replay

#### `GET /v1/ops/webhook-endpoints` — List Registered Webhook Targets

- **Headers:** `Authorization: Bearer cb_live_...`
- **Response (`200 OK`):**

```json
{
  "items": [
    {
      "id": "9a1b2c3d-4e5f-6a7b-8c9d-0e1f2a3b4c5d",
      "url": "https://hooks.tenant-crm.example/chatterbetter",
      "signing_secret_masked": "whsec_****8f2a",
      "is_active": true,
      "created_at": "2026-12-01T08:30:00.000Z"
    }
  ]
}
```

#### `POST /v1/ops/webhook-endpoints` — Register Webhook Target

Returns `signing_secret` in plaintext **once** upon creation.

- **Headers:** `Authorization: Bearer cb_live_...`, `Content-Type: application/json`
- **Request Body:**

```json
{
  "url": "https://hooks.tenant-crm.example/chatterbetter",
  "is_active": true
}
```

- **Response (`201 Created`):**

```json
{
  "id": "9a1b2c3d-4e5f-6a7b-8c9d-0e1f2a3b4c5d",
  "url": "https://hooks.tenant-crm.example/chatterbetter",
  "signing_secret": "whsec_4a8c2e1f9b7d6a5c3e1f0a9b8c7d6e5f8f2a",
  "signing_secret_masked": "whsec_****8f2a",
  "is_active": true,
  "created_at": "2026-12-01T10:22:00.000Z"
}
```

#### `DELETE /v1/ops/webhook-endpoints/{id}` — Delete Webhook Target

- **Headers:** `Authorization: Bearer cb_live_...`
- **Response (`204 No Content`)**
- **Errors:** `401 UNAUTHORIZED`, `404 NOT_FOUND`, `429 RATE_LIMIT_EXCEEDED`.

#### `GET /v1/ops/webhooks` — Inspect Outbound Webhook Deliveries

- **Headers:** `Authorization: Bearer cb_live_...`
- **Query Parameters:** `cursor` (`string`), `limit` (`integer`, default `20`, max `100`), `status` (`"pending" | "delivered" | "failed" | "timeout"`), `call_id` (`uuid`).
- **Response (`200 OK`):**

```json
{
  "items": [
    {
      "id": "d1e2f3a4-b5c6-4d7e-8f9a-0b1c2d3e4f5a",
      "endpoint_id": "9a1b2c3d-4e5f-6a7b-8c9d-0e1f2a3b4c5d",
      "endpoint_url": "https://hooks.tenant-crm.example/chatterbetter",
      "call_id": "3fa85f64-5717-4562-b3fc-2c963f66afa6",
      "event_type": "call.scored",
      "status": "failed",
      "http_status": 500,
      "latency_ms": 412,
      "attempt": 1,
      "signed_headers": {
        "X-ChatterBetter-Timestamp": "1796123885",
        "X-ChatterBetter-Signature": "t=1796123885,v1=9e8f7d6c5b4a...",
        "X-ChatterBetter-Event": "call.scored",
        "X-ChatterBetter-Delivery-Id": "d1e2f3a4-b5c6-4d7e-8f9a-0b1c2d3e4f5a"
      },
      "payload": {
        "event": "call.scored",
        "call_id": "3fa85f64-5717-4562-b3fc-2c963f66afa6",
        "overall_score": 78
      },
      "created_at": "2026-12-01T10:18:05.000Z"
    }
  ],
  "next_cursor": null,
  "has_more": false
}
```

#### `POST /v1/ops/webhooks/{id}/replay` — Re-dispatch Webhook Delivery

Creates a new `webhook_deliveries` row (incrementing `attempt`) and pushes a job to Redis Stream `chatterbetter:webhooks:outbound`.

- **Headers:** `Authorization: Bearer cb_live_...`
- **Request Body:** Empty (`{}` optional).
- **Response (`202 Accepted`):**

```json
{
  "delivery_id": "e2f3a4b5-c6d7-4e8f-9a0b-1c2d3e4f5a6b",
  "replayed_from_id": "d1e2f3a4-b5c6-4d7e-8f9a-0b1c2d3e4f5a",
  "status": "pending",
  "attempt": 2,
  "queued_at": "2026-12-01T10:26:00.000Z"
}
```

- **Errors:** `401 UNAUTHORIZED`, `404 NOT_FOUND`, `429 RATE_LIMIT_EXCEEDED`.

---

### 1.8 Ops — Dead-Letter Queue (DLQ) Endpoints

#### `GET /v1/ops/dlq` — Inspect Failed AI Jobs

- **Headers:** `Authorization: Bearer cb_live_...`
- **Query Parameters:** `cursor` (`string`), `limit` (`integer`, default `20`, max `100`), `include_resolved` (`boolean`, optional, default `false`).
- **Response (`200 OK`):**

```json
{
  "items": [
    {
      "id": "f4a5b6c7-d8e9-4f0a-1b2c-3d4e5f6a7b8c",
      "tenant_id": "11111111-2222-3333-4444-555555555555",
      "call_id": "99999999-8888-7777-6666-555555555555",
      "stream_message_id": "1796123400123-0",
      "payload": {
        "event_id": "evt_01J9X...",
        "idempotency_key": "99999999-8888-7777-6666-555555555555:v1",
        "tenant_id": "11111111-2222-3333-4444-555555555555",
        "call_id": "99999999-8888-7777-6666-555555555555",
        "rubric_id": "6f9619ff-8b86-d011-b42d-00c04fc964ff",
        "audio_object_key": "tenants/.../sample.wav",
        "has_pre_transcript": false,
        "attempt": 4
      },
      "error_message": "LLM upstream rate limit (429) exceeded after 4 attempts",
      "attempts": 4,
      "resolved_at": null,
      "created_at": "2026-12-01T09:45:00.000Z"
    }
  ],
  "next_cursor": null,
  "has_more": false
}
```

#### `POST /v1/ops/dlq/{id}/retry` — Requeue Dead-Letter Job

Marks `dlq_jobs.resolved_at = now()`, sets `calls.status = 'queued'`, resets `attempt = 1`, and publishes the original event (preserving `idempotency_key`) to `chatterbetter:calls:completed`.

- **Headers:** `Authorization: Bearer cb_live_...`
- **Request Body:** Empty (`{}` optional).
- **Response (`202 Accepted`):**

```json
{
  "dlq_job_id": "f4a5b6c7-d8e9-4f0a-1b2c-3d4e5f6a7b8c",
  "call_id": "99999999-8888-7777-6666-555555555555",
  "idempotency_key": "99999999-8888-7777-6666-555555555555:v1",
  "stream_message_id": "1796123999000-0",
  "status": "queued",
  "retried_at": "2026-12-01T10:27:00.000Z"
}
```

- **Errors:** `401 UNAUTHORIZED`, `404 NOT_FOUND`, `409 CONFLICT` (if already resolved), `429 RATE_LIMIT_EXCEEDED`.

---

### 1.9 Demo Bootstrap Endpoint

#### `POST /v1/demo/session` — 1-Click Demo Mode Bootstrap

Unauthenticated endpoint enabled only when `SEED_DEMO_DATA=true`. Returns the pre-seeded sandbox tenant credentials (`cb_live_...` API key stored in `web/` localStorage/memory by the Demo Banner) and deterministic seeded entity IDs.

- **Headers:** `Content-Type: application/json` (no `Authorization` required).
- **Request Body:** Empty (`{}` optional).
- **Response (`200 OK`):**

```json
{
  "tenant_id": "11111111-2222-3333-4444-555555555555",
  "tenant_name": "ChatterBetter Sandbox Demo",
  "api_key": "cb_live_demo_chatterbetter_sandbox_2026",
  "rate_limit_rpm": 120,
  "active_rubric_id": "6f9619ff-8b86-d011-b42d-00c04fc964ff",
  "seeded_calls": [
    {
      "id": "3fa85f64-5717-4562-b3fc-2c963f66afa6",
      "title": "Hinglish E-Commerce Refund Escalation",
      "language": "hi-en",
      "status": "completed",
      "overall_score": 78.0
    },
    {
      "id": "4ba96g75-6828-4673-c4ad-3d074a77bfb7",
      "title": "English SaaS Billing Inquiry",
      "language": "en",
      "status": "completed",
      "overall_score": 92.0
    },
    {
      "id": "5cb07h86-7939-4784-d5be-4e185b88c0c8",
      "title": "Fintech Compliance Call (Flagged Miss)",
      "language": "en-IN",
      "status": "completed",
      "overall_score": 61.0
    }
  ],
  "sample_dlq_job_id": "f4a5b6c7-d8e9-4f0a-1b2c-3d4e5f6a7b8c",
  "sample_webhook_delivery_ids": [
    "c0d1e2f3-a4b5-4c6d-7e8f-9a0b1c2d3e4f",
    "d1e2f3a4-b5c6-4d7e-8f9a-0b1c2d3e4f5a"
  ]
}
```

- **Errors:** `403 DEMO_MODE_DISABLED` (when `SEED_DEMO_DATA=false`).

---

### 1.10 Health & Observability Endpoints

| Method & Path | Auth | Success Status & Body |
| :--- | :--- | :--- |
| `GET /healthz` | None | `200 OK` `{ "status": "ok", "service": "gateway" }` |
| `GET /readyz` | None | `200 OK` `{ "status": "ready", "postgres": "ok", "redis": "ok" }` (`503 SERVICE_UNAVAILABLE` if either dependency fails) |
| `GET /metrics` | None (internal) | `200 OK` Prometheus text exposition format (`chatterbetter_ws_active_streams`, `chatterbetter_ws_ack_latency_ms`, `chatterbetter_rate_limit_rejections_total`, `chatterbetter_outbox_lag_seconds`) |

---

## 2. WebSocket Binary & JSON Wire Protocol (`WS /v1/calls/{id}/stream`)

### 2.1 Handshake & Connection Limits

- **Auth:** Browser clients pass `?token=<stream_token>` returned by `POST /v1/calls` (because browser `WebSocket` APIs cannot set custom `Authorization` headers). Server SDK clients may alternatively supply `Authorization: Bearer cb_live_...`.
- **Max Frame Size:** `65,536` bytes (`64 KiB`) hard cap on both binary and text frames.
- **Heartbeat & Timeouts:** Gateway sends WebSocket Ping frames every `15s`; read deadline is `45s` (reset on any incoming frame or Pong).
- **Write Pump Channel:** Bounded channel `cap=64` per connection; slow clients that saturate the channel are disconnected with WebSocket close code `1008` (`Policy Violation`).

### 2.2 Binary Audio Frame Format (Client -> Gateway)

Used when `mode = "audio_pcm"` (e.g., browser `AudioWorklet` downsampling microphone input to **16,000 Hz, 16-bit signed linear PCM, mono, little-endian**).

```text
Byte Offset:  0   1   2   3   4   5   6   7   8 .......................... N
             +---+---+---+---+---+---+---+---+---+---+---+---+---+---+---+
Field:       |     seq_id (uint32 LE)        |    start_ms (uint32 LE)   | Raw Int16 LE PCM Mono Audio ...
             +---+---+---+---+---+---+---+---+---+---+---+---+---+---+---+
Size:        |<---------- 4 bytes ---------->|<-------- 4 bytes -------->|<----- even bytes <= 65,528 ----->|
```

- **`seq_id` (offset `0..3`, `uint32` little-endian):** Strictly monotonic chunk sequence number starting at `1` (`seq_id == prev_seq_id + 1`).
- **`start_ms` (offset `4..7`, `uint32` little-endian):** Millisecond timestamp of the first audio sample in this frame relative to call start (`>= 0`).
- **Payload (offset `8..N`):** Raw 16kHz mono `Int16` little-endian PCM bytes (`N - 8` MUST be `> 0`, an even number of bytes, and total frame size `<= 65536` bytes).
- **Example TypeScript Encoder (`web/`):**

```ts
const frame = new ArrayBuffer(8 + pcmInt16.byteLength);
const view = new DataView(frame);
view.setUint32(0, seqId, true);   // little-endian uint32
view.setUint32(4, startMs, true); // little-endian uint32
new Uint8Array(frame, 8).set(new Uint8Array(pcmInt16.buffer, pcmInt16.byteOffset, pcmInt16.byteLength));
ws.send(frame);
```

- **Example Go Decoder (`gateway/`):**

```go
if len(msg) < 10 || len(msg) > 65536 || (len(msg)-8)%2 != 0 {
    return ErrInvalidBinaryFrame
}
seqID := binary.LittleEndian.Uint32(msg[0:4])
startMs := binary.LittleEndian.Uint32(msg[4:8])
pcmBytes := msg[8:]
```

### 2.3 JSON Text Frames

#### Client -> Gateway: Pre-Transcribed Chunk (`mode = "transcript_chunks"`)

```json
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

#### Client -> Gateway: End of Stream

Sent by the client after all audio or transcript chunks have been transmitted.

```json
{
  "type": "end_stream",
  "total_chunks": 42,
  "duration_ms": 148000
}
```

#### Gateway -> Client: Immediate Chunk Ack (target `<50ms` p95)

Emitted for **every** accepted binary audio frame and **every** accepted JSON `chunk` frame.

```json
{
  "type": "ack",
  "seq_id": 42,
  "received_at_ms": 1796123456789
}
```

#### Gateway -> Client: Stream Closed Confirmation

Emitted immediately after `end_stream` commits the audio upload + PostgreSQL transaction (`calls.status = 'queued'` + `outbox_events` insert), right before closing with `1000 Normal Closure`.

```json
{
  "type": "stream_closed",
  "call_id": "3fa85f64-5717-4562-b3fc-2c963f66afa6",
  "status": "queued",
  "total_chunks": 42,
  "duration_ms": 148000
}
```

#### Gateway -> Client: Protocol / Validation Error Frame

```json
{
  "type": "error",
  "code": "NON_MONOTONIC_SEQ_ID",
  "message": "expected seq_id 43, got 41",
  "seq_id": 41,
  "fatal": true
}
```

### 2.4 WebSocket Close Codes

| Close Code | Meaning |
| :--- | :--- |
| `1000` | Normal stream completion after `end_stream` |
| `1008` | Policy violation: frame > 64KB, invalid binary header, non-monotonic `seq_id`, or slow consumer backpressure overflow |
| `1011` | Internal server error while persisting audio or outbox event |
| `4001` | Unauthorized or expired `stream_token` |
| `4004` | `call_id` not found for tenant or call is not in `ingesting` state |
| `4029` | Tenant WebSocket concurrency or message rate limit exceeded |

---

## 3. Redis Streams Event Schemas & Outbound Webhook Contract

All Redis Streams entries use a uniform 3-field Redis hash entry on `XADD`:

- `event_id`: UUID string
- `event_type`: string (`"call.completed"` | `"webhook.outbound"` | `"call.dlq"`)
- `payload`: UTF-8 JSON string matching the schemas below

### 3.1 Stream 1: `chatterbetter:calls:completed`

- **Producer:** Go Outbox Relay (from `outbox_events`) or Go DLQ Retry API (`POST /v1/ops/dlq/{id}/retry`)
- **Consumer Group:** `qa-workers`

```json
{
  "event_id": "a9c8b7d6-e5f4-4321-8765-1234567890ab",
  "idempotency_key": "3fa85f64-5717-4562-b3fc-2c963f66afa6:v1",
  "tenant_id": "11111111-2222-3333-4444-555555555555",
  "call_id": "3fa85f64-5717-4562-b3fc-2c963f66afa6",
  "rubric_id": "6f9619ff-8b86-d011-b42d-00c04fc964ff",
  "audio_object_key": "tenants/11111111-2222-3333-4444-555555555555/calls/3fa85f64-5717-4562-b3fc-2c963f66afa6.wav",
  "has_pre_transcript": false,
  "attempt": 1
}
```

### 3.2 Stream 2: `chatterbetter:webhooks:outbound`

- **Producer:** Python AI Worker (upon completing or failing a call) or Go Webhook Replay API (`POST /v1/ops/webhooks/{id}/replay`)
- **Consumer Group:** `webhook-dispatchers`

```json
{
  "event_id": "b1c2d3e4-f5a6-4789-9012-abcdef123456",
  "delivery_id": "d1e2f3a4-b5c6-4d7e-8f9a-0b1c2d3e4f5a",
  "tenant_id": "11111111-2222-3333-4444-555555555555",
  "endpoint_id": "9a1b2c3d-4e5f-6a7b-8c9d-0e1f2a3b4c5d",
  "call_id": "3fa85f64-5717-4562-b3fc-2c963f66afa6",
  "event_type": "call.scored",
  "attempt": 1,
  "body": {
    "event": "call.scored",
    "event_id": "b1c2d3e4-f5a6-4789-9012-abcdef123456",
    "occurred_at": "2026-12-01T10:18:05.000Z",
    "tenant_id": "11111111-2222-3333-4444-555555555555",
    "call_id": "3fa85f64-5717-4562-b3fc-2c963f66afa6",
    "rubric_id": "6f9619ff-8b86-d011-b42d-00c04fc964ff",
    "overall_score": 78.0,
    "sentiment": "mixed",
    "talk_ratio": 0.44,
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
}
```

### 3.3 Stream 3: `chatterbetter:calls:dlq`

- **Producer:** Python AI Worker (after 4 failed attempts with backoff `2s, 8s, 32s, 128s`)
- **Consumer Group:** Ops Console / Manual Inspection (also persisted synchronously to PostgreSQL `dlq_jobs`)

```json
{
  "event_id": "c3d4e5f6-a7b8-4901-8234-fedcba654321",
  "dlq_job_id": "f4a5b6c7-d8e9-4f0a-1b2c-3d4e5f6a7b8c",
  "tenant_id": "11111111-2222-3333-4444-555555555555",
  "call_id": "99999999-8888-7777-6666-555555555555",
  "idempotency_key": "99999999-8888-7777-6666-555555555555:v1",
  "original_stream_message_id": "1796123400123-0",
  "attempts": 4,
  "error_message": "LLM upstream rate limit (429) exceeded after 4 attempts",
  "failed_at": "2026-12-01T09:45:00.000Z",
  "original_payload": {
    "event_id": "evt_01J9X...",
    "idempotency_key": "99999999-8888-7777-6666-555555555555:v1",
    "tenant_id": "11111111-2222-3333-4444-555555555555",
    "call_id": "99999999-8888-7777-6666-555555555555",
    "rubric_id": "6f9619ff-8b86-d011-b42d-00c04fc964ff",
    "audio_object_key": "tenants/.../sample.wav",
    "has_pre_transcript": false,
    "attempt": 4
  }
}
```

### 3.4 Outbound Tenant Webhook HTTP Contract & Deterministic Metrics

- **Method:** `POST <webhook_endpoints.url>` (10-second HTTP timeout)
- **Headers:**
  - `Content-Type: application/json`
  - `X-ChatterBetter-Timestamp: <unix_seconds>`
  - `X-ChatterBetter-Signature: t=<unix_seconds>,v1=<hex_hmac_sha256(signing_secret, timestamp + "." + raw_body)>`
  - `X-ChatterBetter-Event: call.scored` (or `call.failed`)
  - `X-ChatterBetter-Delivery-Id: <webhook_deliveries.id>`
- **Replay Protection:** Receiving endpoints reject requests where `abs(now_unix - X-ChatterBetter-Timestamp) > 300` (5 minutes).
- **Deterministic `talk_ratio` Definition:** Both `worker/` and `web/` compute and display `talk_to_listen_ratio = agent_talk_ms / (agent_talk_ms + customer_talk_ms)` (or `0.0` when the denominator is `0`), bounded to `[0.0, 1.0]` to satisfy `calls.talk_ratio`.

---

## 4. Canonical TypeScript Interfaces (`web/src/api/types.ts`)

Copy-pasteable, zero-dependency TypeScript definitions (`strict: true`) matching every REST contract, WebSocket frame, binary header constant, scorecard JSONB schema, and Redis event payload above.

```ts
// ============================================================================
// ChatterBetter Canonical Wire Types (web/src/api/types.ts)
// Frozen against CONTRACTS.md and migrations/001_init.sql
// ============================================================================

// --- Shared Primitives & Envelopes -----------------------------------------

export type UUID = string;
export type ISOTimestamp = string;

export type CallLanguage = 'en' | 'en-IN' | 'hi-en' | 'hi';
export type CallMode = 'audio_pcm' | 'transcript_chunks';
export type CallStatus = 'ingesting' | 'queued' | 'processing' | 'completed' | 'failed';
export type SpeakerRole = 'agent' | 'customer' | 'system' | 'unknown';
export type SentimentLabel = 'positive' | 'neutral' | 'mixed' | 'negative';
export type FlagType = 'compliance_miss' | 'objection' | 'coaching_moment';
export type FlagSeverity = 'low' | 'medium' | 'high';
export type WebhookDeliveryStatus = 'pending' | 'delivered' | 'failed' | 'timeout';

export type ApiErrorCode =
  | 'UNAUTHORIZED'
  | 'FORBIDDEN'
  | 'NOT_FOUND'
  | 'VALIDATION_ERROR'
  | 'CONFLICT'
  | 'PAYLOAD_TOO_LARGE'
  | 'RATE_LIMIT_EXCEEDED'
  | 'DEMO_MODE_DISABLED'
  | 'INTERNAL_ERROR'
  | 'SERVICE_UNAVAILABLE';

export interface ApiErrorEnvelope {
  error: {
    code: ApiErrorCode;
    message: string;
    request_id: string;
  };
}

export interface PaginatedResponse<T> {
  items: T[];
  next_cursor: string | null;
  has_more: boolean;
}

// --- Calls & Studio Bundle -------------------------------------------------

export interface CreateCallRequest {
  external_ref?: string | null;
  agent_name?: string;
  language?: CallLanguage;
  mode?: CallMode;
  rubric_id?: UUID | null;
}

export interface CreateCallResponse {
  call_id: UUID;
  tenant_id: UUID;
  status: 'ingesting';
  language: CallLanguage;
  mode: CallMode;
  rubric_id: UUID;
  ws_url: string;
  stream_token: string;
  stream_token_expires_at: ISOTimestamp;
  created_at: ISOTimestamp;
}

export interface ListCallsParams {
  cursor?: string;
  limit?: number;
  status?: CallStatus;
  sentiment?: SentimentLabel;
  min_score?: number;
  max_score?: number;
  flag_type?: FlagType;
  from?: ISOTimestamp;
  to?: ISOTimestamp;
  q?: string;
}

export interface FlagCounts {
  compliance_miss: number;
  objection: number;
  coaching_moment: number;
}

export interface CallSummary {
  id: UUID;
  tenant_id: UUID;
  external_ref: string | null;
  agent_name: string;
  language: CallLanguage;
  status: CallStatus;
  duration_ms: number | null;
  talk_ratio: number | null;
  overall_score: number | null;
  sentiment: SentimentLabel | null;
  flag_counts: FlagCounts;
  created_at: ISOTimestamp;
  completed_at: ISOTimestamp | null;
}

export interface CallRecord {
  id: UUID;
  tenant_id: UUID;
  external_ref: string | null;
  agent_name: string;
  language: CallLanguage;
  status: CallStatus;
  audio_object_key: string | null;
  duration_ms: number | null;
  talk_ratio: number | null;
  overall_score: number | null;
  created_at: ISOTimestamp;
  completed_at: ISOTimestamp | null;
}

export interface TranscriptSegment {
  id: UUID;
  call_id: UUID;
  seq_id: number;
  speaker: SpeakerRole;
  start_ms: number;
  end_ms: number;
  text: string;
  confidence: number | null;
}

// --- Auto-QA Scorecard JSONB Schema ----------------------------------------

export interface SentimentArcPoint {
  time_ms: number;
  score: number; // [-1.0, 1.0]
}

export interface ScorecardSentiment {
  overall: SentimentLabel;
  trajectory: string;
  arc_points: SentimentArcPoint[];
}

export interface AcousticMetrics {
  agent_talk_ms: number;
  customer_talk_ms: number;
  talk_to_listen_ratio: number; // [0.0, 1.0]
  interruption_count: number;
  longest_monologue_ms: number;
}

export interface CriterionResult {
  criterion_id: string;
  label: string;
  passed: boolean;
  score: number;
  max_score: number;
  evidence_start_ms: number;
  evidence_end_ms: number;
  rationale: string;
}

export interface ScorecardFlag {
  type: FlagType;
  label: string;
  severity: FlagSeverity;
  start_ms: number;
  end_ms: number;
}

export interface ScorecardFindings {
  overall_score: number;
  sentiment: ScorecardSentiment;
  summary: string;
  metrics: AcousticMetrics;
  criteria_results: CriterionResult[];
  flags: ScorecardFlag[];
}

export interface QaScorecard {
  id: UUID;
  call_id: UUID;
  rubric_id: UUID;
  idempotency_key: string;
  overall_score: number;
  sentiment: SentimentLabel;
  summary: string;
  findings_json: ScorecardFindings;
  model_name: string;
  processing_ms: number;
  created_at: ISOTimestamp;
}

export interface QaOverride {
  id: UUID;
  scorecard_id: UUID;
  reviewer_name: string;
  criterion_id: string;
  ai_score: number;
  human_score: number;
  note: string;
  created_at: ISOTimestamp;
}

export interface CallDetailResponse {
  call: CallRecord;
  audio_url: string | null;
  audio_url_expires_at: ISOTimestamp | null;
  segments: TranscriptSegment[];
  scorecard: QaScorecard | null;
  overrides: QaOverride[];
  calibrated_score: number | null;
}

export interface CreateOverrideRequest {
  reviewer_name: string;
  criterion_id: string;
  human_score: number;
  note: string;
}

export interface CreateOverrideResponse {
  override: QaOverride;
  ai_overall_score: number;
  calibrated_score: number;
  calibration_delta: number;
  agreement_rate_pct: number;
}

// --- Rubrics ---------------------------------------------------------------

export interface RubricCriterion {
  criterion_id: string;
  label: string;
  description: string;
  weight: number;
  mandatory_compliance: boolean;
}

export interface RubricCalibrationStats {
  scored_calls: number;
  override_count: number;
  ai_vs_human_agreement_rate_pct: number;
  avg_score_drift: number;
}

export interface QaRubric {
  id: UUID;
  tenant_id: UUID;
  name: string;
  version: number;
  is_active: boolean;
  criteria: RubricCriterion[];
  calibration_stats: RubricCalibrationStats;
  created_at: ISOTimestamp;
}

export interface ListRubricsResponse {
  items: QaRubric[];
}

export interface UpsertRubricRequest {
  name: string;
  is_active?: boolean;
  criteria: RubricCriterion[];
}

// --- Ops: API Keys, Webhooks, DLQ ------------------------------------------

export interface ApiKeySummary {
  id: UUID;
  name: string;
  key_prefix: string;
  revoked_at: ISOTimestamp | null;
  created_at: ISOTimestamp;
}

export interface RateLimitStatus {
  limit_rpm: number;
  remaining_rpm: number;
  reset_at: ISOTimestamp;
}

export interface ListApiKeysResponse {
  items: ApiKeySummary[];
  rate_limit: RateLimitStatus;
}

export interface CreateApiKeyRequest {
  name: string;
}

export interface CreateApiKeyResponse extends ApiKeySummary {
  secret: string; // Returned once on creation (cb_live_...)
}

export interface WebhookEndpointSummary {
  id: UUID;
  url: string;
  signing_secret_masked: string;
  is_active: boolean;
  created_at: ISOTimestamp;
}

export interface ListWebhookEndpointsResponse {
  items: WebhookEndpointSummary[];
}

export interface CreateWebhookEndpointRequest {
  url: string;
  is_active?: boolean;
}

export interface CreateWebhookEndpointResponse extends WebhookEndpointSummary {
  signing_secret: string; // Returned once on creation (whsec_...)
}

export interface WebhookSignedHeaders {
  'X-ChatterBetter-Timestamp': string;
  'X-ChatterBetter-Signature': string;
  'X-ChatterBetter-Event': string;
  'X-ChatterBetter-Delivery-Id': string;
}

export interface WebhookDelivery {
  id: UUID;
  endpoint_id: UUID;
  endpoint_url: string;
  call_id: UUID | null;
  event_type: string;
  status: WebhookDeliveryStatus;
  http_status: number | null;
  latency_ms: number | null;
  attempt: number;
  signed_headers: WebhookSignedHeaders;
  payload: Record<string, unknown>;
  created_at: ISOTimestamp;
}

export interface ReplayWebhookResponse {
  delivery_id: UUID;
  replayed_from_id: UUID;
  status: 'pending';
  attempt: number;
  queued_at: ISOTimestamp;
}

export interface DlqJob {
  id: UUID;
  tenant_id: UUID;
  call_id: UUID | null;
  stream_message_id: string;
  payload: CallCompletedEventPayload;
  error_message: string;
  attempts: number;
  resolved_at: ISOTimestamp | null;
  created_at: ISOTimestamp;
}

export interface RetryDlqJobResponse {
  dlq_job_id: UUID;
  call_id: UUID | null;
  idempotency_key: string;
  stream_message_id: string;
  status: 'queued';
  retried_at: ISOTimestamp;
}

// --- Demo Bootstrap --------------------------------------------------------

export interface DemoSeededCall {
  id: UUID;
  title: string;
  language: CallLanguage;
  status: CallStatus;
  overall_score: number;
}

export interface DemoSessionResponse {
  tenant_id: UUID;
  tenant_name: string;
  api_key: string;
  rate_limit_rpm: number;
  active_rubric_id: UUID;
  seeded_calls: DemoSeededCall[];
  sample_dlq_job_id: UUID;
  sample_webhook_delivery_ids: UUID[];
}

// --- WebSocket Wire Protocol -----------------------------------------------

export const WS_BINARY_HEADER_BYTES = 8 as const;
export const WS_MAX_FRAME_BYTES = 65536 as const;
export const WS_MAX_PCM_PAYLOAD_BYTES = WS_MAX_FRAME_BYTES - WS_BINARY_HEADER_BYTES; // 65528
export const WS_PCM_SAMPLE_RATE_HZ = 16000 as const;

export interface WsChunkFrame {
  type: 'chunk';
  seq_id: number;
  speaker: SpeakerRole;
  start_ms: number;
  end_ms: number;
  text: string;
  is_final: boolean;
}

export interface WsEndStreamFrame {
  type: 'end_stream';
  total_chunks: number;
  duration_ms: number;
}

export type WsClientMessage = WsChunkFrame | WsEndStreamFrame;

export interface WsAckFrame {
  type: 'ack';
  seq_id: number;
  received_at_ms: number;
}

export interface WsStreamClosedFrame {
  type: 'stream_closed';
  call_id: UUID;
  status: 'queued';
  total_chunks: number;
  duration_ms: number;
}

export interface WsErrorFrame {
  type: 'error';
  code: string;
  message: string;
  seq_id?: number;
  fatal: boolean;
}

export type WsServerMessage = WsAckFrame | WsStreamClosedFrame | WsErrorFrame;

// --- Redis Streams Event Payloads ------------------------------------------

export interface CallCompletedEventPayload {
  event_id: UUID;
  idempotency_key: string;
  tenant_id: UUID;
  call_id: UUID;
  rubric_id: UUID;
  audio_object_key: string | null;
  has_pre_transcript: boolean;
  attempt: number;
}

export interface WebhookCallScoredBody {
  event: 'call.scored';
  event_id: UUID;
  occurred_at: ISOTimestamp;
  tenant_id: UUID;
  call_id: UUID;
  rubric_id: UUID;
  overall_score: number;
  sentiment: SentimentLabel;
  talk_ratio: number;
  flags: ScorecardFlag[];
}

export interface WebhookOutboundEventPayload {
  event_id: UUID;
  delivery_id: UUID;
  tenant_id: UUID;
  endpoint_id: UUID;
  call_id: UUID;
  event_type: 'call.scored' | 'call.failed';
  attempt: number;
  body: WebhookCallScoredBody | Record<string, unknown>;
}

export interface CallDlqEventPayload {
  event_id: UUID;
  dlq_job_id: UUID;
  tenant_id: UUID;
  call_id: UUID;
  idempotency_key: string;
  original_stream_message_id: string;
  attempts: number;
  error_message: string;
  failed_at: ISOTimestamp;
  original_payload: CallCompletedEventPayload;
}
```
