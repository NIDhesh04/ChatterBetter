from __future__ import annotations

import asyncio
from pathlib import Path

import boto3
from botocore.config import Config as BotoConfig


class AudioStorage:
    """Async wrapper around boto3 S3/MinIO for downloading private call audio."""

    def __init__(
        self,
        endpoint_url: str,
        access_key: str,
        secret_key: str,
        bucket: str,
        region: str = "us-east-1",
    ) -> None:
        self.bucket = bucket
        self._client = boto3.client(
            "s3",
            endpoint_url=endpoint_url,
            aws_access_key_id=access_key,
            aws_secret_access_key=secret_key,
            region_name=region,
            config=BotoConfig(s3={"addressing_style": "path"}),
        )

    async def download_audio(self, object_key: str, dest_path: Path) -> Path:
        dest_path.parent.mkdir(parents=True, exist_ok=True)
        await asyncio.to_thread(
            self._client.download_file,
            self.bucket,
            object_key,
            str(dest_path),
        )
        return dest_path
