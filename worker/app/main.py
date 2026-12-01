from __future__ import annotations

import asyncio
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager
from typing import Any

import redis.asyncio as aioredis
import structlog
from fastapi import FastAPI, Response
from fastapi.responses import JSONResponse

from app.config import get_settings
from app.consumer import CallQAConsumer, WebhookConsumer, ensure_consumer_groups
from app.db import Database
from app.logging_setup import configure_logging
from app.metrics import WorkerMetrics
from app.storage import AudioStorage
from app.webhooks.dispatcher import WebhookDispatcher

logger = structlog.get_logger(__name__)


@asynccontextmanager
async def lifespan(app: FastAPI) -> AsyncIterator[None]:
    settings = get_settings()
    configure_logging()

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
    metrics = WorkerMetrics()
    dispatcher = WebhookDispatcher(db=db, metrics=metrics)

    qa_consumer = CallQAConsumer(
        settings=settings, db=db, rdb=rdb, storage=storage, metrics=metrics
    )
    wh_consumer = WebhookConsumer(settings=settings, rdb=rdb, dispatcher=dispatcher)

    stop_event = asyncio.Event()
    tasks = [
        asyncio.create_task(qa_consumer.run(stop_event), name="qa-consumer"),
        asyncio.create_task(qa_consumer.run_janitor(stop_event), name="qa-janitor"),
        asyncio.create_task(wh_consumer.run(stop_event), name="webhook-consumer"),
    ]

    app.state.db = db
    app.state.rdb = rdb
    app.state.metrics = metrics
    logger.info(
        "worker_started",
        stt_provider=settings.stt_provider,
        llm_provider=settings.llm_provider,
    )

    try:
        yield
    finally:
        stop_event.set()
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        await rdb.aclose()
        await db.close()
        logger.info("worker_stopped")


app = FastAPI(title="ChatterBetter AI & Auto-QA Worker", version="0.1.0", lifespan=lifespan)


@app.get("/healthz")
async def healthz() -> dict[str, str]:
    return {"status": "ok", "service": "worker"}


@app.get("/readyz")
async def readyz() -> Response:
    db: Database = app.state.db
    rdb: aioredis.Redis = app.state.rdb
    try:
        await db.ping()
        await rdb.ping()
    except Exception as exc:  # noqa: BLE001
        return JSONResponse(
            status_code=503,
            content={"status": "unavailable", "detail": str(exc)},
        )
    return JSONResponse(
        status_code=200,
        content={"status": "ready", "postgres": "ok", "redis": "ok"},
    )


@app.get("/metrics")
async def metrics_endpoint() -> Response:
    worker_metrics: WorkerMetrics = app.state.metrics
    body: Any = worker_metrics.render_prometheus()
    return Response(content=body, media_type="text/plain; version=0.0.4; charset=utf-8")
