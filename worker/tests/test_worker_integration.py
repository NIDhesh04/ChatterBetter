from __future__ import annotations

import asyncio
import json
import math
import os
import struct
import tempfile
from collections.abc import Sequence
from pathlib import Path
from uuid import uuid4

import boto3
import pytest
import redis.asyncio as aioredis
from botocore.config import Config as BotoConfig
from fastapi.testclient import TestClient

from app.config import Settings
from app.consumer import (
    GROUP_QA_WORKERS,
    STREAM_CALLS_COMPLETED,
    STREAM_CALLS_DLQ,
    STREAM_WEBHOOKS_OUTBOUND,
    CallQAConsumer,
    ensure_consumer_groups,
)
from app.db import Database
from app.main import app
from app.metrics import WorkerMetrics
from app.qa.grader import MockRuleBasedGrader
from app.qa.schemas import AcousticMetrics, RubricCriterion, ScorecardFindings
from app.storage import AudioStorage
from app.stt.base import Segment


def _db_url() -> str:
    return os.getenv(
        "DATABASE_URL",
        "postgres://chatterbetter:chatterbetter_dev_pw@postgres:5432/chatterbetter?sslmode=disable",
    )


def _redis_url() -> str:
    return os.getenv("REDIS_URL", "redis://redis:6379/0")


def _settings(**overrides: object) -> Settings:
    params: dict[str, object] = {
        "database_url": _db_url(),
        "redis_url": _redis_url(),
        "s3_endpoint": os.getenv("S3_ENDPOINT", "http://minio:9000"),
        "s3_bucket": os.getenv("S3_BUCKET", "chatterbetter-audio"),
        "s3_access_key": os.getenv("S3_ACCESS_KEY", "chatterbetter_minio"),
        "s3_secret_key": os.getenv("S3_SECRET_KEY", "chatterbetter_minio_pw"),
        "llm_provider": "mock",
        "retry_backoff_seconds": "0,0,0,0",
        "max_retry_attempts": 4,
    }
    params.update(overrides)
    return Settings(**params)  # type: ignore[arg-type]


def _build_wav_bytes(duration_sec: int = 1) -> bytes:
    sample_rate = 16000
    n = sample_rate * duration_sec
    pcm = b"".join(
        struct.pack("<h", int(8000 * math.sin(2 * math.pi * 440.0 * i / sample_rate)))
        for i in range(n)
    )
    data_size = len(pcm)
    header = (
        b"RIFF"
        + struct.pack("<I", 36 + data_size)
        + b"WAVEfmt "
        + struct.pack("<IHHIIHH", 16, 1, 1, sample_rate, sample_rate * 2, 2, 16)
        + b"data"
        + struct.pack("<I", data_size)
    )
    return header + pcm


class _CountingStubTranscriber:
    def __init__(self) -> None:
        self.calls = 0

    async def transcribe(
        self,
        audio_path: Path | None,
        *,
        tenant_id: str,
        call_id: str,
        language: str,
    ) -> list[Segment]:
        del tenant_id, call_id, language
        assert audio_path is not None and audio_path.exists()
        self.calls += 1
        return [
            Segment(
                speaker="agent",
                start_ms=500,
                end_ms=4000,
                text="Namaste, can you confirm your order #CB-8841?",
                confidence=0.96,
            ),
            Segment(
                speaker="customer",
                start_ms=4500,
                end_ms=9000,
                text="Bhaiya mera order abhi tak dispatch nahi hua, refund chahiye.",
                confidence=0.93,
            ),
            Segment(
                speaker="agent",
                start_ms=9500,
                end_ms=14500,
                text="I have initiated your refund; it will reflect within 3 to 5 business days.",
                confidence=0.95,
            ),
        ]


class _CountingGrader(MockRuleBasedGrader):
    def __init__(self) -> None:
        self.calls = 0

    async def grade(
        self,
        *,
        segments: Sequence[Segment],
        criteria: Sequence[RubricCriterion],
        acoustic_metrics: AcousticMetrics,
        language: str,
    ) -> tuple[ScorecardFindings, str]:
        self.calls += 1
        return await super().grade(
            segments=segments,
            criteria=criteria,
            acoustic_metrics=acoustic_metrics,
            language=language,
        )


class _AlwaysFailingGrader:
    async def grade(
        self,
        *,
        segments: Sequence[Segment],
        criteria: Sequence[RubricCriterion],
        acoustic_metrics: AcousticMetrics,
        language: str,
    ) -> tuple[ScorecardFindings, str]:
        del segments, criteria, acoustic_metrics, language
        raise RuntimeError("simulated upstream LLM 429 rate limit")


@pytest.fixture
async def infra_deps() -> tuple[Database, aioredis.Redis, AudioStorage, Settings]:
    settings = _settings()
    db = Database(settings.database_url)
    await db.open()
    rdb: aioredis.Redis = aioredis.from_url(settings.redis_url, decode_responses=True)
    await ensure_consumer_groups(rdb)
    storage = AudioStorage(
        endpoint_url=settings.s3_endpoint,
        access_key=settings.s3_access_key,
        secret_key=settings.s3_secret_key,
        bucket=settings.s3_bucket,
        region=settings.s3_region,
    )
    try:
        yield db, rdb, storage, settings
    finally:
        await rdb.aclose()
        await db.close()


async def _seed_call_and_rubric(
    db: Database,
    *,
    audio_object_key: str | None = None,
    has_webhook: bool = False,
) -> tuple[str, str, str]:
    tenant_id = str(uuid4())
    rubric_id = str(uuid4())
    call_id = str(uuid4())
    criteria = [
        {
            "criterion_id": "verify_identity",
            "label": "Verified order ID",
            "description": "Confirm order ID",
            "weight": 40,
            "mandatory_compliance": True,
        },
        {
            "criterion_id": "sla_disclosure",
            "label": "Disclosed SLA timeline",
            "description": "State 3-5 business days",
            "weight": 60,
            "mandatory_compliance": True,
        },
    ]
    async with db._pool.connection() as conn:  # noqa: SLF001
        await conn.execute(
            """
            INSERT INTO tenants (id, name, plan_tier, rate_limit_rpm)
            VALUES (%s, %s, 'starter', 120)
            """,
            (tenant_id, f"worker-int-{tenant_id[:8]}"),
        )
        await conn.execute(
            """
            INSERT INTO qa_rubrics (id, tenant_id, name, version, criteria_json, is_active)
            VALUES (%s, %s, 'Worker Test Rubric', 1, %s::jsonb, true)
            """,
            (rubric_id, tenant_id, json.dumps(criteria)),
        )
        await conn.execute(
            """
            INSERT INTO calls (
                id, tenant_id, agent_name, language, status, audio_object_key, duration_ms
            )
            VALUES (%s, %s, 'Worker Agent', 'hi-en', 'queued', %s, 15000)
            """,
            (call_id, tenant_id, audio_object_key),
        )
        if has_webhook:
            await conn.execute(
                """
                INSERT INTO webhook_endpoints (id, tenant_id, url, signing_secret, is_active)
                VALUES (%s, %s, 'https://tenant.example/webhook', 'cb_sig_test', true)
                """,
                (str(uuid4()), tenant_id),
            )
    return tenant_id, rubric_id, call_id


async def test_e2e_redis_to_scorecard_and_idempotency(
    infra_deps: tuple[Database, aioredis.Redis, AudioStorage, Settings],
) -> None:
    db, rdb, storage, settings = infra_deps
    call_id_hint = str(uuid4())
    audio_key = f"tenants/test/calls/{call_id_hint}.wav"

    # Upload WAV audio to MinIO so FFmpeg normalization runs on real object storage
    s3 = boto3.client(
        "s3",
        endpoint_url=settings.s3_endpoint,
        aws_access_key_id=settings.s3_access_key,
        aws_secret_access_key=settings.s3_secret_key,
        region_name=settings.s3_region,
        config=BotoConfig(s3={"addressing_style": "path"}),
    )
    with tempfile.NamedTemporaryFile(suffix=".wav") as tmp:
        tmp.write(_build_wav_bytes(1))
        tmp.flush()
        s3.upload_file(tmp.name, settings.s3_bucket, audio_key)

    tenant_id, rubric_id, call_id = await _seed_call_and_rubric(
        db, audio_object_key=audio_key, has_webhook=True
    )
    created_stream_ids: list[str] = []
    webhook_stream_ids: list[str] = []

    try:
        transcriber = _CountingStubTranscriber()
        grader = _CountingGrader()
        metrics = WorkerMetrics()
        consumer = CallQAConsumer(
            settings=settings,
            db=db,
            rdb=rdb,
            storage=storage,
            metrics=metrics,
            transcriber=transcriber,
            grader=grader,
        )

        event_payload = {
            "event_id": str(uuid4()),
            "idempotency_key": f"{call_id}:v1",
            "tenant_id": tenant_id,
            "call_id": call_id,
            "rubric_id": rubric_id,
            "audio_object_key": audio_key,
            "has_pre_transcript": False,
            "attempt": 1,
        }

        # Publish twice to verify real XREADGROUP processing + duplicate idempotency skip
        for _ in range(2):
            msg_id = await rdb.xadd(
                STREAM_CALLS_COMPLETED,
                {
                    "event_id": str(event_payload["event_id"]),
                    "event_type": "call.completed",
                    "payload": json.dumps(event_payload),
                },
            )
            created_stream_ids.append(msg_id)

        stop_event = asyncio.Event()
        task = asyncio.create_task(consumer.run(stop_event))
        try:
            for _ in range(50):
                row = await db.get_call(tenant_id, call_id)
                pending = await rdb.xpending(STREAM_CALLS_COMPLETED, GROUP_QA_WORKERS)
                if row and row["status"] == "completed" and pending["pending"] == 0:
                    break
                await asyncio.sleep(0.1)
        finally:
            stop_event.set()
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)

        # Transcriber & Grader must each run exactly ONCE despite 2 identical events
        assert transcriber.calls == 1
        assert grader.calls == 1

        call_row = await db.get_call(tenant_id, call_id)
        assert call_row is not None
        assert call_row["status"] == "completed"
        assert call_row["overall_score"] == 100.0
        assert call_row["talk_ratio"] is not None

        async with db._pool.connection() as conn:  # noqa: SLF001
            cur = await conn.execute(
                "SELECT COUNT(*) AS cnt FROM qa_scorecards WHERE call_id = %s AND tenant_id = %s",
                (call_id, tenant_id),
            )
            cnt_row = await cur.fetchone()
            assert cnt_row is not None and cnt_row["cnt"] == 1

        # Verify outbound webhook was queued on chatterbetter:webhooks:outbound
        wh_msgs = await rdb.xrevrange(STREAM_WEBHOOKS_OUTBOUND, count=10)
        found_wh = False
        for w_id, w_fields in wh_msgs:
            parsed = json.loads(w_fields.get("payload", "{}"))
            if parsed.get("call_id") == call_id:
                found_wh = True
                webhook_stream_ids.append(w_id)
                assert parsed["event_type"] == "call.scored"
        assert found_wh
    finally:
        if created_stream_ids:
            await rdb.xdel(STREAM_CALLS_COMPLETED, *created_stream_ids)
        if webhook_stream_ids:
            await rdb.xdel(STREAM_WEBHOOKS_OUTBOUND, *webhook_stream_ids)
        s3.delete_object(Bucket=settings.s3_bucket, Key=audio_key)
        async with db._pool.connection() as conn:  # noqa: SLF001
            await conn.execute("DELETE FROM tenants WHERE id = %s", (tenant_id,))


async def test_forced_failure_exhausts_retries_and_routes_to_dlq(
    infra_deps: tuple[Database, aioredis.Redis, AudioStorage, Settings],
) -> None:
    db, rdb, storage, _ = infra_deps
    fast_settings = _settings(max_retry_attempts=2, retry_backoff_seconds="0,0")
    tenant_id, rubric_id, call_id = await _seed_call_and_rubric(db, has_webhook=False)

    # Pre-seed segment so PassthroughTranscriber runs cleanly before failing grader
    async with db._pool.connection() as conn:  # noqa: SLF001
        await conn.execute(
            """
            INSERT INTO transcript_segments (
                call_id, tenant_id, seq_id, speaker, start_ms, end_ms, text
            )
            VALUES (%s, %s, 1, 'customer', 0, 2000, 'Need help with refund.')
            """,
            (call_id, tenant_id),
        )

    dlq_stream_ids: list[str] = []
    try:
        metrics = WorkerMetrics()
        consumer = CallQAConsumer(
            settings=fast_settings,
            db=db,
            rdb=rdb,
            storage=storage,
            metrics=metrics,
            grader=_AlwaysFailingGrader(),
        )

        payload = {
            "event_id": str(uuid4()),
            "idempotency_key": f"{call_id}:v1",
            "tenant_id": tenant_id,
            "call_id": call_id,
            "rubric_id": rubric_id,
            "audio_object_key": None,
            "has_pre_transcript": True,
            "attempt": 1,
        }
        await rdb.xadd(
            STREAM_CALLS_COMPLETED,
            {
                "event_id": str(payload["event_id"]),
                "event_type": "call.completed",
                "payload": json.dumps(payload),
            },
        )

        stop_event = asyncio.Event()
        task = asyncio.create_task(consumer.run(stop_event))
        try:
            for _ in range(50):
                row = await db.get_call(tenant_id, call_id)
                if row and row["status"] == "failed":
                    break
                await asyncio.sleep(0.1)
        finally:
            stop_event.set()
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)

        row = await db.get_call(tenant_id, call_id)
        assert row is not None and row["status"] == "failed"

        async with db._pool.connection() as conn:  # noqa: SLF001
            cur = await conn.execute(
                """
                SELECT attempts, error_message
                FROM dlq_jobs
                WHERE call_id = %s AND tenant_id = %s
                """,
                (call_id, tenant_id),
            )
            dlq_row = await cur.fetchone()
            assert dlq_row is not None
            assert dlq_row["attempts"] == 2
            assert "429" in dlq_row["error_message"]

        dlq_msgs = await rdb.xrevrange(STREAM_CALLS_DLQ, count=10)
        found_dlq = False
        for d_id, d_fields in dlq_msgs:
            parsed = json.loads(d_fields.get("payload", "{}"))
            if parsed.get("call_id") == call_id:
                found_dlq = True
                dlq_stream_ids.append(d_id)
                assert parsed["attempts"] == 2
        assert found_dlq
    finally:
        if dlq_stream_ids:
            await rdb.xdel(STREAM_CALLS_DLQ, *dlq_stream_ids)
        async with db._pool.connection() as conn:  # noqa: SLF001
            await conn.execute("DELETE FROM tenants WHERE id = %s", (tenant_id,))


def test_fastapi_health_ready_and_metrics() -> None:
    with TestClient(app) as client:
        h = client.get("/healthz")
        assert h.status_code == 200
        assert h.json()["status"] == "ok"

        r = client.get("/readyz")
        assert r.status_code == 200
        assert r.json()["status"] == "ready"

        m = client.get("/metrics")
        assert m.status_code == 200
        assert "chatterbetter_qa_job_duration_seconds" in m.text
        assert "chatterbetter_dlq_routed_total" in m.text
        assert "chatterbetter_webhook_delivery_total" in m.text
