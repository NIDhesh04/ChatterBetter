from __future__ import annotations

import json
from dataclasses import dataclass
from typing import Any
from uuid import UUID

from psycopg.rows import dict_row
from psycopg.types.json import Jsonb
from psycopg_pool import AsyncConnectionPool


@dataclass(frozen=True, slots=True)
class SegmentRow:
    seq_id: int
    speaker: str
    start_ms: int
    end_ms: int
    text: str
    confidence: float | None = None


class Database:
    """Async PostgreSQL repository strictly enforcing tenant_id scoping on every query."""

    def __init__(self, database_url: str) -> None:
        self._pool: AsyncConnectionPool[Any] = AsyncConnectionPool(
            conninfo=database_url,
            min_size=0,
            max_size=15,
            max_idle=120.0,
            max_lifetime=300.0,
            check=AsyncConnectionPool.check_connection,
            open=False,
            kwargs={"row_factory": dict_row},
        )

    async def open(self) -> None:
        await self._pool.open(wait=True)

    async def close(self) -> None:
        await self._pool.close()

    async def ping(self) -> None:
        async with self._pool.connection() as conn:
            await conn.execute("SELECT 1")

    async def scorecard_exists_by_idempotency_key(
        self, tenant_id: str, idempotency_key: str
    ) -> bool:
        async with self._pool.connection() as conn:
            cur = await conn.execute(
                """
                SELECT 1
                FROM qa_scorecards
                WHERE tenant_id = %s AND idempotency_key = %s
                LIMIT 1
                """,
                (tenant_id, idempotency_key),
            )
            return (await cur.fetchone()) is not None

    async def get_call(self, tenant_id: str, call_id: str) -> dict[str, Any] | None:
        async with self._pool.connection() as conn:
            cur = await conn.execute(
                """
                SELECT id, tenant_id, external_ref, agent_name, language, status,
                       audio_object_key, duration_ms, talk_ratio, overall_score,
                       created_at, completed_at
                FROM calls
                WHERE id = %s AND tenant_id = %s
                """,
                (call_id, tenant_id),
            )
            row = await cur.fetchone()
            return dict(row) if row is not None else None

    async def set_call_status(self, tenant_id: str, call_id: str, status: str) -> None:
        async with self._pool.connection() as conn:
            await conn.execute(
                """
                UPDATE calls
                SET status = %s
                WHERE id = %s AND tenant_id = %s
                """,
                (status, call_id, tenant_id),
            )

    async def get_rubric(self, tenant_id: str, rubric_id: str) -> dict[str, Any] | None:
        async with self._pool.connection() as conn:
            cur = await conn.execute(
                """
                SELECT id, tenant_id, name, version, criteria_json, is_active, created_at
                FROM qa_rubrics
                WHERE id = %s AND tenant_id = %s
                """,
                (rubric_id, tenant_id),
            )
            row = await cur.fetchone()
            if row is not None:
                return dict(row)
            cur = await conn.execute(
                """
                SELECT id, tenant_id, name, version, criteria_json, is_active, created_at
                FROM qa_rubrics
                WHERE tenant_id = %s AND is_active = true
                ORDER BY created_at DESC, version DESC
                LIMIT 1
                """,
                (tenant_id,),
            )
            row = await cur.fetchone()
            return dict(row) if row is not None else None

    async def get_transcript_segments(self, tenant_id: str, call_id: str) -> list[SegmentRow]:
        async with self._pool.connection() as conn:
            cur = await conn.execute(
                """
                SELECT seq_id, speaker, start_ms, end_ms, text, confidence
                FROM transcript_segments
                WHERE call_id = %s AND tenant_id = %s
                ORDER BY seq_id ASC
                """,
                (call_id, tenant_id),
            )
            rows = await cur.fetchall()
            return [
                SegmentRow(
                    seq_id=int(r["seq_id"]),
                    speaker=str(r["speaker"]),
                    start_ms=int(r["start_ms"]),
                    end_ms=int(r["end_ms"]),
                    text=str(r["text"]),
                    confidence=float(r["confidence"]) if r["confidence"] is not None else None,
                )
                for r in rows
            ]

    async def insert_transcript_segments(
        self, tenant_id: str, call_id: str, segments: list[SegmentRow]
    ) -> None:
        if not segments:
            return
        async with self._pool.connection() as conn:
            async with conn.transaction():
                async with conn.cursor() as cur:
                    await cur.executemany(
                        """
                        INSERT INTO transcript_segments (
                            call_id, tenant_id, seq_id, speaker, start_ms, end_ms, text, confidence
                        ) VALUES (%s, %s, %s, %s, %s, %s, %s, %s)
                        ON CONFLICT (call_id, seq_id) DO UPDATE
                        SET speaker = EXCLUDED.speaker,
                            start_ms = EXCLUDED.start_ms,
                            end_ms = EXCLUDED.end_ms,
                            text = EXCLUDED.text,
                            confidence = EXCLUDED.confidence
                        WHERE transcript_segments.tenant_id = EXCLUDED.tenant_id
                        """,
                        [
                            (
                                call_id,
                                tenant_id,
                                seg.seq_id,
                                seg.speaker,
                                seg.start_ms,
                                seg.end_ms,
                                seg.text,
                                seg.confidence,
                            )
                            for seg in segments
                        ],
                    )

    async def persist_scorecard_and_complete_call(
        self,
        *,
        tenant_id: str,
        call_id: str,
        rubric_id: str,
        idempotency_key: str,
        overall_score: float,
        talk_ratio: float,
        sentiment: str,
        summary: str,
        findings_json: dict[str, Any],
        model_name: str,
        processing_ms: int,
    ) -> UUID:
        async with self._pool.connection() as conn:
            async with conn.transaction():
                cur = await conn.execute(
                    """
                    INSERT INTO qa_scorecards (
                        call_id, tenant_id, rubric_id, idempotency_key,
                        overall_score, sentiment, summary, findings_json,
                        model_name, processing_ms
                    ) VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s)
                    ON CONFLICT (idempotency_key) DO UPDATE
                    SET overall_score = EXCLUDED.overall_score
                    WHERE qa_scorecards.tenant_id = EXCLUDED.tenant_id
                    RETURNING id
                    """,
                    (
                        call_id,
                        tenant_id,
                        rubric_id,
                        idempotency_key,
                        overall_score,
                        sentiment,
                        summary,
                        Jsonb(findings_json),
                        model_name,
                        processing_ms,
                    ),
                )
                row = await cur.fetchone()
                if row is None:
                    raise RuntimeError("failed to insert qa_scorecard")
                scorecard_id: UUID = row["id"]

                await conn.execute(
                    """
                    UPDATE calls
                    SET status = 'completed',
                        talk_ratio = %s,
                        overall_score = %s,
                        completed_at = now()
                    WHERE id = %s AND tenant_id = %s
                    """,
                    (talk_ratio, overall_score, call_id, tenant_id),
                )
                return scorecard_id

    async def record_dlq_and_fail_call(
        self,
        *,
        tenant_id: str,
        call_id: str,
        stream_message_id: str,
        payload: dict[str, Any],
        error_message: str,
        attempts: int,
    ) -> UUID:
        async with self._pool.connection() as conn:
            async with conn.transaction():
                cur = await conn.execute(
                    """
                    INSERT INTO dlq_jobs (
                        tenant_id, call_id, stream_message_id, payload, error_message, attempts
                    ) VALUES (%s, %s, %s, %s, %s, %s)
                    RETURNING id
                    """,
                    (
                        tenant_id,
                        call_id,
                        stream_message_id,
                        Jsonb(payload),
                        error_message[:2000],
                        attempts,
                    ),
                )
                row = await cur.fetchone()
                if row is None:
                    raise RuntimeError("failed to insert dlq_job")

                await conn.execute(
                    """
                    UPDATE calls
                    SET status = 'failed'
                    WHERE id = %s AND tenant_id = %s
                    """,
                    (call_id, tenant_id),
                )
                dlq_id: UUID = row["id"]
                return dlq_id

    async def list_active_webhook_endpoints(self, tenant_id: str) -> list[dict[str, Any]]:
        async with self._pool.connection() as conn:
            cur = await conn.execute(
                """
                SELECT id, tenant_id, url, signing_secret, is_active, created_at
                FROM webhook_endpoints
                WHERE tenant_id = %s AND is_active = true
                ORDER BY created_at ASC
                """,
                (tenant_id,),
            )
            rows = await cur.fetchall()
            return [dict(r) for r in rows]

    async def get_webhook_endpoint(
        self, tenant_id: str, endpoint_id: str
    ) -> dict[str, Any] | None:
        async with self._pool.connection() as conn:
            cur = await conn.execute(
                """
                SELECT id, tenant_id, url, signing_secret, is_active, created_at
                FROM webhook_endpoints
                WHERE id = %s AND tenant_id = %s
                """,
                (endpoint_id, tenant_id),
            )
            row = await cur.fetchone()
            return dict(row) if row is not None else None

    async def create_pending_webhook_delivery(
        self,
        *,
        tenant_id: str,
        endpoint_id: str,
        call_id: str,
        event_type: str,
        payload: dict[str, Any],
        attempt: int = 1,
    ) -> UUID:
        async with self._pool.connection() as conn:
            cur = await conn.execute(
                """
                INSERT INTO webhook_deliveries (
                    tenant_id, endpoint_id, call_id, event_type, payload, attempt, status
                ) VALUES (%s, %s, %s, %s, %s, %s, 'pending')
                RETURNING id
                """,
                (
                    tenant_id,
                    endpoint_id,
                    call_id,
                    event_type,
                    Jsonb(json.loads(json.dumps(payload))),
                    attempt,
                ),
            )
            row = await cur.fetchone()
            if row is None:
                raise RuntimeError("failed to insert webhook_delivery")
            delivery_id: UUID = row["id"]
            return delivery_id

    async def update_webhook_delivery_result(
        self,
        *,
        tenant_id: str,
        delivery_id: str,
        http_status: int | None,
        latency_ms: int,
        status: str,
    ) -> None:
        async with self._pool.connection() as conn:
            await conn.execute(
                """
                UPDATE webhook_deliveries
                SET http_status = %s,
                    latency_ms = %s,
                    status = %s
                WHERE id = %s AND tenant_id = %s
                """,
                (http_status, latency_ms, status, delivery_id, tenant_id),
            )
