from __future__ import annotations

import asyncio
import json
import random
import tempfile
import time
from datetime import UTC, datetime
from pathlib import Path
from typing import Any
from uuid import uuid4

import redis.asyncio as aioredis
import structlog
from redis.exceptions import ResponseError

from app.config import Settings
from app.db import Database, SegmentRow
from app.metrics import WorkerMetrics
from app.qa.grader import RubricGrader, build_grader
from app.qa.metrics import compute_acoustic_metrics
from app.qa.schemas import RubricCriterion
from app.storage import AudioStorage
from app.stt.base import Segment, Transcriber, normalize_audio_ffmpeg
from app.stt.passthrough import PassthroughTranscriber
from app.stt.sarvam import SarvamTranscriber
from app.stt.whisper import FasterWhisperTranscriber
from app.webhooks.dispatcher import WebhookDispatcher

STREAM_CALLS_COMPLETED = "chatterbetter:calls:completed"
GROUP_QA_WORKERS = "qa-workers"

STREAM_WEBHOOKS_OUTBOUND = "chatterbetter:webhooks:outbound"
GROUP_WEBHOOK_DISPATCHERS = "webhook-dispatchers"

STREAM_CALLS_DLQ = "chatterbetter:calls:dlq"

logger = structlog.get_logger(__name__)


async def ensure_consumer_groups(rdb: aioredis.Redis) -> None:
    """Idempotently create Redis Streams consumer groups with MKSTREAM."""
    for stream, group in (
        (STREAM_CALLS_COMPLETED, GROUP_QA_WORKERS),
        (STREAM_WEBHOOKS_OUTBOUND, GROUP_WEBHOOK_DISPATCHERS),
    ):
        try:
            await rdb.xgroup_create(stream, group, id="0", mkstream=True)
        except ResponseError as exc:
            if "BUSYGROUP" not in str(exc):
                raise


class CallQAConsumer:
    """Consumes chatterbetter:calls:completed, runs STT + Auto-QA, and routes retries/DLQ."""

    def __init__(
        self,
        *,
        settings: Settings,
        db: Database,
        rdb: aioredis.Redis,
        storage: AudioStorage,
        metrics: WorkerMetrics,
        transcriber: Transcriber | None = None,
        grader: RubricGrader | None = None,
    ) -> None:
        self._settings = settings
        self._db = db
        self._rdb = rdb
        self._storage = storage
        self._metrics = metrics
        self._passthrough = PassthroughTranscriber(db)
        self._transcriber: Transcriber = transcriber or self._build_transcriber(settings)
        self._grader: RubricGrader = grader or build_grader(settings)

    @staticmethod
    def _build_transcriber(settings: Settings) -> Transcriber:
        provider = settings.stt_provider.lower()
        if provider == "sarvam":
            return SarvamTranscriber(api_key=settings.sarvam_api_key)
        return FasterWhisperTranscriber(model_size=settings.whisper_model_size)

    async def run(self, stop_event: asyncio.Event) -> None:
        """Main XREADGROUP loop for chatterbetter:calls:completed."""
        await ensure_consumer_groups(self._rdb)
        while not stop_event.is_set():
            try:
                batches: Any = await self._rdb.xreadgroup(
                    groupname=GROUP_QA_WORKERS,
                    consumername=self._settings.consumer_name,
                    streams={STREAM_CALLS_COMPLETED: ">"},
                    count=5,
                    block=1000,
                )
                for _stream, entries in batches:
                    for msg_id, fields in entries:
                        await self.process_entry(msg_id, fields)
            except asyncio.CancelledError:
                raise
            except Exception as exc:  # noqa: BLE001
                logger.error("qa_consumer_loop_error", error=str(exc))
                await asyncio.sleep(1.0)

    async def run_janitor(self, stop_event: asyncio.Event) -> None:
        """Periodically reclaim stalled PEL entries idle > pel_idle_ms via XAUTOCLAIM."""
        while not stop_event.is_set():
            try:
                await asyncio.wait_for(
                    stop_event.wait(), timeout=self._settings.janitor_interval_seconds
                )
                return
            except TimeoutError:
                pass

            try:
                await self.reclaim_stale_messages()
            except asyncio.CancelledError:
                raise
            except Exception as exc:  # noqa: BLE001
                logger.error("qa_janitor_error", error=str(exc))

    async def reclaim_stale_messages(self) -> int:
        res = await self._rdb.xautoclaim(
            name=STREAM_CALLS_COMPLETED,
            groupname=GROUP_QA_WORKERS,
            consumername=self._settings.consumer_name,
            min_idle_time=self._settings.pel_idle_ms,
            start_id="0-0",
            count=25,
        )
        # redis-py returns (next_start_id, [(msg_id, fields), ...], deleted_ids)
        claimed = res[1] if len(res) > 1 else []
        for msg_id, fields in claimed:
            await self.process_entry(msg_id, fields)
        return len(claimed)

    async def process_entry(self, msg_id: str, fields: dict[str, str]) -> None:
        payload_raw = fields.get("payload", "{}")
        payload: dict[str, Any] = json.loads(payload_raw)

        tenant_id = str(payload["tenant_id"])
        call_id = str(payload["call_id"])
        event_id = str(payload.get("event_id") or fields.get("event_id") or msg_id)
        rubric_id = str(payload["rubric_id"])
        idempotency_key = str(payload["idempotency_key"])
        audio_object_key = payload.get("audio_object_key")
        has_pre_transcript = bool(payload.get("has_pre_transcript", False))
        attempt = int(payload.get("attempt", 1))

        structlog.contextvars.clear_contextvars()
        structlog.contextvars.bind_contextvars(
            tenant_id=tenant_id, call_id=call_id, event_id=event_id, attempt=attempt
        )

        job_start = time.monotonic()
        try:
            if await self._db.scorecard_exists_by_idempotency_key(tenant_id, idempotency_key):
                logger.info("qa_job_duplicate_skipped", idempotency_key=idempotency_key)
                await self._rdb.xack(STREAM_CALLS_COMPLETED, GROUP_QA_WORKERS, msg_id)
                return

            call_row = await self._db.get_call(tenant_id, call_id)
            if call_row is None:
                raise RuntimeError(f"call {call_id} not found for tenant {tenant_id}")

            await self._db.set_call_status(tenant_id, call_id, "processing")

            language = str(call_row["language"])
            stt_start = time.monotonic()
            if has_pre_transcript:
                segments = await self._passthrough.transcribe(
                    None, tenant_id=tenant_id, call_id=call_id, language=language
                )
            else:
                if not audio_object_key:
                    raise RuntimeError("audio_object_key missing when has_pre_transcript=false")
                segments = await self._run_audio_stt(
                    tenant_id=tenant_id,
                    call_id=call_id,
                    language=language,
                    audio_object_key=str(audio_object_key),
                )
                await self._db.insert_transcript_segments(
                    tenant_id,
                    call_id,
                    [
                        SegmentRow(
                            seq_id=idx + 1,
                            speaker=seg.speaker,
                            start_ms=seg.start_ms,
                            end_ms=seg.end_ms,
                            text=seg.text,
                            confidence=seg.confidence,
                        )
                        for idx, seg in enumerate(segments)
                    ],
                )
            self._metrics.qa_job_duration_seconds.labels(stage="stt").observe(
                max(0.0, time.monotonic() - stt_start)
            )

            acoustic_metrics = compute_acoustic_metrics(segments)

            rubric_row = await self._db.get_rubric(tenant_id, rubric_id)
            if rubric_row is None:
                raise RuntimeError(f"rubric {rubric_id} not found for tenant {tenant_id}")

            raw_criteria = rubric_row["criteria_json"]
            criteria = [RubricCriterion.model_validate(item) for item in raw_criteria]

            llm_start = time.monotonic()
            findings, model_name = await self._grader.grade(
                segments=segments,
                criteria=criteria,
                acoustic_metrics=acoustic_metrics,
                language=language,
            )
            self._metrics.qa_job_duration_seconds.labels(stage="llm").observe(
                max(0.0, time.monotonic() - llm_start)
            )

            total_ms = max(1, int(round((time.monotonic() - job_start) * 1000)))
            await self._db.persist_scorecard_and_complete_call(
                tenant_id=tenant_id,
                call_id=call_id,
                rubric_id=str(rubric_row["id"]),
                idempotency_key=idempotency_key,
                overall_score=findings.overall_score,
                talk_ratio=acoustic_metrics.talk_to_listen_ratio,
                sentiment=findings.sentiment.overall,
                summary=findings.summary,
                findings_json=findings.model_dump(),
                model_name=model_name,
                processing_ms=total_ms,
            )

            await self._enqueue_webhooks(
                tenant_id=tenant_id,
                call_id=call_id,
                rubric_id=str(rubric_row["id"]),
                overall_score=findings.overall_score,
                sentiment=findings.sentiment.overall,
                talk_ratio=acoustic_metrics.talk_to_listen_ratio,
                flags=[f.model_dump() for f in findings.flags],
            )

            self._metrics.qa_job_duration_seconds.labels(stage="total").observe(
                max(0.0, time.monotonic() - job_start)
            )
            await self._rdb.xack(STREAM_CALLS_COMPLETED, GROUP_QA_WORKERS, msg_id)
            logger.info(
                "qa_job_completed",
                overall_score=findings.overall_score,
                processing_ms=total_ms,
                model_name=model_name,
            )
        except Exception as exc:  # noqa: BLE001
            await self._handle_failure(
                msg_id=msg_id,
                payload=payload,
                tenant_id=tenant_id,
                call_id=call_id,
                idempotency_key=idempotency_key,
                attempt=attempt,
                error=exc,
            )
        finally:
            structlog.contextvars.clear_contextvars()

    async def _run_audio_stt(
        self,
        *,
        tenant_id: str,
        call_id: str,
        language: str,
        audio_object_key: str,
    ) -> list[Segment]:
        with tempfile.TemporaryDirectory(prefix="cb-audio-") as tmpdir:
            tmp = Path(tmpdir)
            raw_path = tmp / "raw_input"
            norm_path = tmp / "normalized.wav"
            await self._storage.download_audio(audio_object_key, raw_path)
            await normalize_audio_ffmpeg(raw_path, norm_path)
            return await self._transcriber.transcribe(
                norm_path,
                tenant_id=tenant_id,
                call_id=call_id,
                language=language,
            )

    async def _enqueue_webhooks(
        self,
        *,
        tenant_id: str,
        call_id: str,
        rubric_id: str,
        overall_score: float,
        sentiment: str,
        talk_ratio: float,
        flags: list[dict[str, Any]],
    ) -> None:
        endpoints = await self._db.list_active_webhook_endpoints(tenant_id)
        if not endpoints:
            return

        occurred_at = datetime.now(UTC).isoformat().replace("+00:00", "Z")
        for ep in endpoints:
            event_id = str(uuid4())
            body = {
                "event": "call.scored",
                "event_id": event_id,
                "occurred_at": occurred_at,
                "tenant_id": tenant_id,
                "call_id": call_id,
                "rubric_id": rubric_id,
                "overall_score": overall_score,
                "sentiment": sentiment,
                "talk_ratio": talk_ratio,
                "flags": flags,
            }
            delivery_id = await self._db.create_pending_webhook_delivery(
                tenant_id=tenant_id,
                endpoint_id=str(ep["id"]),
                call_id=call_id,
                event_type="call.scored",
                payload=body,
                attempt=1,
            )
            outbound_payload = {
                "event_id": event_id,
                "delivery_id": str(delivery_id),
                "tenant_id": tenant_id,
                "endpoint_id": str(ep["id"]),
                "call_id": call_id,
                "event_type": "call.scored",
                "attempt": 1,
                "body": body,
            }
            await self._rdb.xadd(
                STREAM_WEBHOOKS_OUTBOUND,
                {
                    "event_id": event_id,
                    "event_type": "webhook.outbound",
                    "payload": json.dumps(outbound_payload),
                },
            )

    async def _handle_failure(
        self,
        *,
        msg_id: str,
        payload: dict[str, Any],
        tenant_id: str,
        call_id: str,
        idempotency_key: str,
        attempt: int,
        error: Exception,
    ) -> None:
        err_str = f"{type(error).__name__}: {error}"
        max_attempts = self._settings.max_retry_attempts

        if attempt < max_attempts:
            schedule = self._settings.backoff_schedule()
            base_delay = schedule[min(attempt - 1, len(schedule) - 1)]
            if base_delay > 0:
                await asyncio.sleep(base_delay * random.uniform(0.85, 1.15))

            next_payload = dict(payload)
            next_event_id = str(uuid4())
            next_payload["event_id"] = next_event_id
            next_payload["attempt"] = attempt + 1

            await self._rdb.xadd(
                STREAM_CALLS_COMPLETED,
                {
                    "event_id": next_event_id,
                    "event_type": "call.completed",
                    "payload": json.dumps(next_payload),
                },
            )
            await self._rdb.xack(STREAM_CALLS_COMPLETED, GROUP_QA_WORKERS, msg_id)
            logger.warning(
                "qa_job_requeued",
                next_attempt=attempt + 1,
                error=err_str,
            )
            return

        # Exhausted retries: persist to dlq_jobs, fail call, push to DLQ stream, XACK.
        dlq_job_id = await self._db.record_dlq_and_fail_call(
            tenant_id=tenant_id,
            call_id=call_id,
            stream_message_id=msg_id,
            payload=payload,
            error_message=err_str,
            attempts=attempt,
        )
        dlq_event_id = str(uuid4())
        dlq_event = {
            "event_id": dlq_event_id,
            "dlq_job_id": str(dlq_job_id),
            "tenant_id": tenant_id,
            "call_id": call_id,
            "idempotency_key": idempotency_key,
            "original_stream_message_id": msg_id,
            "attempts": attempt,
            "error_message": err_str,
            "failed_at": datetime.now(UTC).isoformat().replace("+00:00", "Z"),
            "original_payload": payload,
        }
        await self._rdb.xadd(
            STREAM_CALLS_DLQ,
            {
                "event_id": dlq_event_id,
                "event_type": "call.dlq",
                "payload": json.dumps(dlq_event),
            },
        )
        self._metrics.dlq_routed_total.inc()
        await self._rdb.xack(STREAM_CALLS_COMPLETED, GROUP_QA_WORKERS, msg_id)
        logger.error("qa_job_routed_to_dlq", dlq_job_id=str(dlq_job_id), error=err_str)


class WebhookConsumer:
    """Consumes chatterbetter:webhooks:outbound and dispatches HMAC-signed POSTs."""

    def __init__(
        self,
        *,
        settings: Settings,
        rdb: aioredis.Redis,
        dispatcher: WebhookDispatcher,
    ) -> None:
        self._settings = settings
        self._rdb = rdb
        self._dispatcher = dispatcher

    async def run(self, stop_event: asyncio.Event) -> None:
        await ensure_consumer_groups(self._rdb)
        while not stop_event.is_set():
            try:
                batches: Any = await self._rdb.xreadgroup(
                    groupname=GROUP_WEBHOOK_DISPATCHERS,
                    consumername=self._settings.consumer_name,
                    streams={STREAM_WEBHOOKS_OUTBOUND: ">"},
                    count=10,
                    block=1000,
                )
                for _stream, entries in batches:
                    for msg_id, fields in entries:
                        await self.process_entry(msg_id, fields)
            except asyncio.CancelledError:
                raise
            except Exception as exc:  # noqa: BLE001
                logger.error("webhook_consumer_loop_error", error=str(exc))
                await asyncio.sleep(1.0)

    async def process_entry(self, msg_id: str, fields: dict[str, str]) -> None:
        payload_raw = fields.get("payload", "{}")
        event: dict[str, Any] = json.loads(payload_raw)
        try:
            await self._dispatcher.dispatch(event)
        finally:
            await self._rdb.xack(STREAM_WEBHOOKS_OUTBOUND, GROUP_WEBHOOK_DISPATCHERS, msg_id)
