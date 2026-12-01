# ChatterBetter Production Deployment Guide

Deploy ChatterBetter across **Vercel** (frontend), **Railway** or **Render** (Go gateway, Python worker, PostgreSQL 17, Redis 7), and **Cloudflare R2** (private S3-compatible audio storage).

> **Why persistent containers for backend:** `gateway/` holds stateful WebSocket connections + a 250ms Transactional Outbox poller, and `worker/` runs continuous `asyncio` Redis Streams (`XREADGROUP` + `XAUTOCLAIM`) consumers + `ffmpeg`. Serverless platforms (Vercel Functions / AWS Lambda) cannot run either backend service.

---

## Step 1 — Cloudflare R2 (Private Audio Bucket)

1. In Cloudflare Dashboard → **R2 Object Storage**, create a private bucket: `chatterbetter-audio`.
2. Create an **R2 API Token** with **Object Read & Write** permissions for `chatterbetter-audio` and save your **Access Key ID**, **Secret Access Key**, and **S3 Endpoint** (`https://<ACCOUNT_ID>.r2.cloudflarestorage.com`).
3. Configure **CORS Policy** on `chatterbetter-audio` so WaveSurfer.js in the browser can fetch presigned WAV URLs directly:

```json
[
  {
    "AllowedOrigins": [
      "https://<YOUR_VERCEL_DOMAIN>.vercel.app",
      "http://localhost:5173"
    ],
    "AllowedMethods": ["GET", "HEAD"],
    "AllowedHeaders": ["*"],
    "ExposeHeaders": ["ETag", "Content-Length", "Content-Range", "Accept-Ranges"],
    "MaxAgeSeconds": 3600
  }
]
```

---

## Step 2 — Railway (Postgres + Redis + `gateway` + `worker`)

Create a new Railway project backed by this GitHub repository and provision 4 services:

1. **PostgreSQL** (managed Railway database)
2. **Redis** (managed Railway Redis)
3. **`gateway` service** (Root Directory: `gateway`, Dockerfile: `gateway/Dockerfile`)
4. **`worker` service** (Root Directory: `worker`, Dockerfile: `worker/Dockerfile`)

### 2A. Apply Database Schema (One-Time)

Before sending live traffic, run `migrations/000001_init.up.sql` against the managed Postgres `DATABASE_PUBLIC_URL`:

```bash
psql "$DATABASE_PUBLIC_URL" -f migrations/000001_init.up.sql
```

*(Or run `migrate -path ./migrations -database "$DATABASE_PUBLIC_URL" up`.)*

### 2B. `gateway` Environment Variables

Enable **Public Networking** on `gateway` to obtain `https://<GATEWAY_DOMAIN>`. Note that `gateway` respects Railway's injected `PORT` automatically.

| Variable | Value |
| :--- | :--- |
| `DATABASE_URL` | `${{Postgres.DATABASE_URL}}` |
| `REDIS_URL` | `${{Redis.REDIS_URL}}` |
| `GATEWAY_PUBLIC_URL` | `https://<GATEWAY_DOMAIN>` |
| `CORS_ALLOWED_ORIGIN` | `https://<YOUR_VERCEL_DOMAIN>.vercel.app` *(comma-separated allowlist supported)* |
| `STREAM_TOKEN_SECRET` | Strong random 32+ byte secret |
| `SEED_DEMO_DATA` | `true` *(seeds interactive Demo tenant + neural WAV files on boot)* |
| `OUTBOX_POLL_INTERVAL_MS` | `250` |
| `S3_ENDPOINT` | `https://<ACCOUNT_ID>.r2.cloudflarestorage.com` |
| `S3_PUBLIC_ENDPOINT` | `https://<ACCOUNT_ID>.r2.cloudflarestorage.com` |
| `S3_BUCKET` | `chatterbetter-audio` |
| `S3_REGION` | `auto` |
| `S3_ACCESS_KEY` | `<R2_ACCESS_KEY_ID>` |
| `S3_SECRET_KEY` | `<R2_SECRET_ACCESS_KEY>` |
| `S3_USE_SSL` | `true` |

### 2C. `worker` Environment Variables

`worker` does not require a public domain (only internal access to Postgres, Redis, and R2), though its FastAPI healthcheck (`/readyz`) works on `${PORT:-8000}` if exposed.

| Variable | Value |
| :--- | :--- |
| `DATABASE_URL` | `${{Postgres.DATABASE_URL}}` |
| `REDIS_URL` | `${{Redis.REDIS_URL}}` |
| `S3_ENDPOINT` | `https://<ACCOUNT_ID>.r2.cloudflarestorage.com` |
| `S3_BUCKET` | `chatterbetter-audio` |
| `S3_REGION` | `auto` |
| `S3_ACCESS_KEY` | `<R2_ACCESS_KEY_ID>` |
| `S3_SECRET_KEY` | `<R2_SECRET_ACCESS_KEY>` |
| `STT_PROVIDER` | `faster_whisper` *(or `sarvam`)* |
| `WHISPER_MODEL_SIZE` | `tiny` on <1 GB RAM containers, or `base` on 2+ GB RAM |
| `SARVAM_API_KEY` | Optional — required only if `STT_PROVIDER=sarvam` |
| `LLM_PROVIDER` | `mock` *(free deterministic grader)* or `openai` |
| `OPENAI_API_KEY` | Optional — required only if `LLM_PROVIDER=openai` |
| `OPENAI_MODEL` | `gpt-4o-mini` |

> **RAM Sizing Note:** `faster_whisper` with `WHISPER_MODEL_SIZE=base` requires ~1–2 GB RAM under load. On smaller starter containers (512 MB–1 GB RAM), set `WHISPER_MODEL_SIZE=tiny` or use `STT_PROVIDER=sarvam` with `SARVAM_API_KEY` to offload STT to Sarvam's API.

*(Render Alternative: deploy `gateway/` as a **Web Service** on Starter+ tier — avoid Free spin-down so WebSockets and the 250ms outbox relay stay alive — and `worker/` as a **Background Worker**, connecting managed Postgres + Key Value.)*

---

## Step 3 — Vercel (`web/`)

Import this GitHub repository in Vercel:

- **Root Directory:** `web`
- **Framework Preset:** `Vite` (`web/vercel.json` already configures SPA fallback rewrites to `/index.html`)
- **Build Command:** `bun run build` *(or `npm run build`)*
- **Output Directory:** `dist`

Set these **Environment Variables** in Vercel:

| Variable | Value |
| :--- | :--- |
| `VITE_USE_MOCKS` | `false` |
| `VITE_API_BASE_URL` | `https://<GATEWAY_DOMAIN>` |
| `VITE_WS_BASE_URL` | `wss://<GATEWAY_DOMAIN>` |

Redeploy Vercel after saving env vars (`VITE_*` variables are baked into the bundle at build time).

---

## Step 4 — Post-Deploy Verification

1. **Gateway health:** `curl https://<GATEWAY_DOMAIN>/readyz` → `{"postgres":"ok","redis":"ok","status":"ready"}`.
2. **Demo Mode & Audio Playback:** Open `https://<YOUR_VERCEL_DOMAIN>.vercel.app`, click **Launch Interactive Demo**, open the Hinglish Refund call, and verify WaveSurfer plays the WAV audio from R2 without CORS errors.
3. **Live Stream Simulator:** Open **Live Monitor** (`/live`), run **1-Click Call Simulator**, verify `<50ms` WebSocket `ack` latency, pipeline progression (`Queued → Processing → Completed`), and open the newly scored call in Call Studio.
4. **Ops & DLQ Retry:** Open **Ops Console** (`/ops`), check API Keys and Webhook logs, and click **Retry** on the seeded DLQ call to confirm it resolves cleanly.
