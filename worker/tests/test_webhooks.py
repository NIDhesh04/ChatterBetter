from __future__ import annotations

import json
import os
import time
from uuid import uuid4

import httpx

from app.db import Database
from app.metrics import WorkerMetrics
from app.webhooks.dispatcher import (
    WebhookDispatcher,
    sign_webhook_payload,
    verify_webhook_signature,
)


def _db_url() -> str:
    return os.getenv(
        "DATABASE_URL",
        "postgres://chatterbetter:chatterbetter_dev_pw@postgres:5432/chatterbetter?sslmode=disable",
    )


def test_hmac_signature_verification_and_replay_window() -> None:
    secret = "cb_sig_test_secret_1234"
    body = b'{"event":"call.scored","overall_score":88}'
    now = 1_796_123_885
    sig = sign_webhook_payload(secret, now, body)

    assert verify_webhook_signature(secret, str(now), sig, body, now_unix=now + 60)
    # Tampered payload must fail
    assert not verify_webhook_signature(
        secret, str(now), sig, b'{"overall_score":100}', now_unix=now
    )
    # Expired (> 300s) timestamp must fail
    assert not verify_webhook_signature(secret, str(now), sig, body, now_unix=now + 301)


async def test_webhook_dispatcher_records_signed_delivery() -> None:
    db = Database(_db_url())
    await db.open()
    tenant_id = str(uuid4())
    endpoint_id = str(uuid4())
    secret = "cb_sig_unit_test_secret"
    captured_headers: dict[str, str] = {}
    captured_body = b""

    async def handler(request: httpx.Request) -> httpx.Response:
        nonlocal captured_body
        captured_headers.update({k.lower(): v for k, v in request.headers.items()})
        captured_body = request.content
        return httpx.Response(200, json={"ok": True})

    try:
        async with db._pool.connection() as conn:  # noqa: SLF001
            await conn.execute(
                """
                INSERT INTO tenants (id, name, plan_tier, rate_limit_rpm)
                VALUES (%s, %s, 'starter', 60)
                """,
                (tenant_id, f"wh-test-{tenant_id[:8]}"),
            )
            await conn.execute(
                """
                INSERT INTO webhook_endpoints (id, tenant_id, url, signing_secret, is_active)
                VALUES (%s, %s, %s, %s, true)
                """,
                (endpoint_id, tenant_id, "https://tenant.example/hook", secret),
            )

        body = {"event": "call.scored", "call_id": str(uuid4()), "overall_score": 91.0}
        async with db._pool.connection() as conn:  # noqa: SLF001
            cur = await conn.execute(
                """
                INSERT INTO webhook_deliveries (
                    tenant_id, endpoint_id, event_type, payload, attempt, status
                )
                VALUES (%s, %s, 'call.scored', %s::jsonb, 1, 'pending')
                RETURNING id
                """,
                (tenant_id, endpoint_id, json.dumps(body)),
            )
            row = await cur.fetchone()
            assert row is not None
            delivery_id = str(row["id"])

        metrics = WorkerMetrics()
        dispatcher = WebhookDispatcher(
            db=db,
            metrics=metrics,
            transport=httpx.MockTransport(handler),
        )
        status = await dispatcher.dispatch(
            {
                "tenant_id": tenant_id,
                "delivery_id": delivery_id,
                "endpoint_id": endpoint_id,
                "event_type": "call.scored",
                "body": body,
            }
        )
        assert status == "delivered"
        assert verify_webhook_signature(
            secret,
            captured_headers["x-chatterbetter-timestamp"],
            captured_headers["x-chatterbetter-signature"],
            captured_body,
            now_unix=int(time.time()) + 5,
        )

        async with db._pool.connection() as conn:  # noqa: SLF001
            cur = await conn.execute(
                """
                SELECT status, http_status
                FROM webhook_deliveries
                WHERE id = %s AND tenant_id = %s
                """,
                (delivery_id, tenant_id),
            )
            saved = await cur.fetchone()
            assert saved is not None
            assert saved["status"] == "delivered"
            assert saved["http_status"] == 200
    finally:
        async with db._pool.connection() as conn:  # noqa: SLF001
            await conn.execute("DELETE FROM tenants WHERE id = %s", (tenant_id,))
        await db.close()
