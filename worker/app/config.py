from __future__ import annotations

import os
import socket
from functools import lru_cache

from pydantic import Field
from pydantic_settings import BaseSettings, SettingsConfigDict


class Settings(BaseSettings):
    """Runtime configuration for the ChatterBetter AI & Auto-QA worker."""

    model_config = SettingsConfigDict(env_file=".env", extra="ignore")

    worker_port: int = Field(default=8000, alias="WORKER_PORT")
    database_url: str = Field(
        default="postgres://chatterbetter:chatterbetter_dev_pw@postgres:5432/chatterbetter?sslmode=disable",
        alias="DATABASE_URL",
    )
    redis_url: str = Field(default="redis://redis:6379/0", alias="REDIS_URL")

    s3_endpoint: str = Field(default="http://minio:9000", alias="S3_ENDPOINT")
    s3_bucket: str = Field(default="chatterbetter-audio", alias="S3_BUCKET")
    s3_region: str = Field(default="us-east-1", alias="S3_REGION")
    s3_access_key: str = Field(
        default_factory=lambda: os.getenv("S3_ACCESS_KEY")
        or os.getenv("MINIO_ROOT_USER")
        or "chatterbetter_minio",
        alias="S3_ACCESS_KEY",
    )
    s3_secret_key: str = Field(
        default_factory=lambda: os.getenv("S3_SECRET_KEY")
        or os.getenv("MINIO_ROOT_PASSWORD")
        or "chatterbetter_minio_pw",
        alias="S3_SECRET_KEY",
    )

    stt_provider: str = Field(default="faster_whisper", alias="STT_PROVIDER")
    whisper_model_size: str = Field(default="base", alias="WHISPER_MODEL_SIZE")
    sarvam_api_key: str = Field(default="", alias="SARVAM_API_KEY")

    llm_provider: str = Field(default="mock", alias="LLM_PROVIDER")
    openai_api_key: str = Field(default="", alias="OPENAI_API_KEY")
    openai_model: str = Field(default="gpt-4o-mini", alias="OPENAI_MODEL")

    consumer_name: str = Field(
        default_factory=lambda: f"worker-{socket.gethostname()}",
        alias="CONSUMER_NAME",
    )
    retry_backoff_seconds: str = Field(default="2,8,32,128", alias="RETRY_BACKOFF_SECONDS")
    max_retry_attempts: int = Field(default=4, alias="MAX_RETRY_ATTEMPTS")
    janitor_interval_seconds: float = Field(default=60.0, alias="JANITOR_INTERVAL_SECONDS")
    pel_idle_ms: int = Field(default=120_000, alias="PEL_IDLE_MS")

    def backoff_schedule(self) -> list[float]:
        """Parse comma-separated backoff delays in seconds."""
        parts = [p.strip() for p in self.retry_backoff_seconds.split(",") if p.strip()]
        if not parts:
            return [2.0, 8.0, 32.0, 128.0]
        return [float(p) for p in parts]


@lru_cache(maxsize=1)
def get_settings() -> Settings:
    return Settings()
