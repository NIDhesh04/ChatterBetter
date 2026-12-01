from __future__ import annotations

import hashlib
import hmac
import json
import time
from typing import Any

import httpx
import structlog

from app.db import Database
from app.metrics import WorkerMetrics

logger = structlog.get_logger(__name__)


def sign_webhook_payload(secret: str, timestamp: int, raw_body: bytes) -> str:
    """Compute X-ChatterBetter-Signature: t=<ts>,v1=<hex_hmac_sha256(secret, ts + '.' + raw)>."""
    signed_payload = f"{timestamp}.".encode() + raw_body
    digest = hmac.new(secret.encode(), signed_payload, hashlib.sha256).hexdigest()
    return f"t={timestamp},v1={digest}"


def verify_webhook_signature(
    secret: str,
    timestamp_header: str,
    signature_header: str,
    raw_body: bytes,
    *,
    tolerance_seconds: int = 300,
    now_unix: int | None = None,
) -> bool:
    """Verify HMAC-SHA256 webhook signature and 5-minute replay window."""
    try:
        ts = int(timestamp_header.strip())
    except ValueError:
        return False

    current = int(time.time()) if now_unix is None else now_unix
    if abs(current - ts) > tolerance_seconds:
        return False

    parts = dict(
        item.split("=", 1) for item in signature_header.split(",") if "=" in item
    )
    if parts.get("t") != str(ts) or "v1" not in parts:
        return False

    expected = sign_webhook_payload(secret, ts, raw_body)
    expected_v1 = expected.split("v1=", 1)[1]
    return hmac.compare_digest(parts["v1"], expected_v1)


class WebhookDispatcher:
    """Dispatches HMAC-SHA256 signed webhook POST requests and logs delivery status."""

    def __init__(
        self,
        db: Database,
        metrics: WorkerMetrics | None = None,
        transport: httpx.AsyncBaseTransport | None = None,
        timeout_seconds: float = 10.0,
    ) -> None:
        self._db = db
        self._metrics = metrics
        self._transport = transport
        self._timeout = timeout_seconds

    async def dispatch(self, event: dict[str, Any]) -> str:
        tenant_id = str(event["tenant_id"])
        delivery_id = str(event["delivery_id"])
        endpoint_id = str(event["endpoint_id"])
        event_type = str(event["event_type"])
        body = event["body"]

        endpoint = await self._db.get_webhook_endpoint(tenant_id, endpoint_id)
        if endpoint is None:
            await self._db.update_webhook_delivery_result(
                tenant_id=tenant_id,
                delivery_id=delivery_id,
                http_status=None,
                latency_ms=0,
                status="failed",
            )
            if self._metrics is not None:
                self._metrics.webhook_delivery_total.labels(status="failed").inc()
            return "failed"

        raw_body = json.dumps(body, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
        ts = int(time.time())
        signature = sign_webhook_payload(str(endpoint["signing_secret"]), ts, raw_body)

        headers = {
            "Content-Type": "application/json",
            "X-ChatterBetter-Timestamp": str(ts),
            "X-ChatterBetter-Signature": signature,
            "X-ChatterBetter-Event": event_type,
            "X-ChatterBetter-Delivery-Id": delivery_id,
        }

        start = time.monotonic()
        http_status: int | None = None
        delivery_status = "failed"

        try:
            async with httpx.AsyncClient(
                timeout=self._timeout, transport=self._transport
            ) as client:
                resp = await client.post(str(endpoint["url"]), content=raw_body, headers=headers)
                http_status = resp.status_code
                delivery_status = "delivered" if 200 <= resp.status_code < 300 else "failed"
        except httpx.TimeoutException as exc:
            delivery_status = "timeout"
            logger.warning("webhook_delivery_timeout", error=str(exc), delivery_id=delivery_id)
        except httpx.HTTPError as exc:
            delivery_status = "failed"
            logger.warning("webhook_delivery_http_error", error=str(exc), delivery_id=delivery_id)

        latency_ms = max(0, int(round((time.monotonic() - start) * 1000)))
        await self._db.update_webhook_delivery_result(
            tenant_id=tenant_id,
            delivery_id=delivery_id,
            http_status=http_status,
            latency_ms=latency_ms,
            status=delivery_status,
        )
        if self._metrics is not None:
            self._metrics.webhook_delivery_total.labels(status=delivery_status).inc()

        logger.info(
            "webhook_delivery_completed",
            delivery_id=delivery_id,
            http_status=http_status,
            latency_ms=latency_ms,
            status=delivery_status,
        )
        return delivery_status
