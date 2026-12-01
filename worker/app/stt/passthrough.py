from __future__ import annotations

from pathlib import Path

from app.db import Database
from app.stt.base import Segment


class PassthroughTranscriber:
    """Loads pre-ingested transcript_segments directly when has_pre_transcript=True."""

    def __init__(self, db: Database) -> None:
        self._db = db

    async def transcribe(
        self,
        audio_path: Path | None,
        *,
        tenant_id: str,
        call_id: str,
        language: str,
    ) -> list[Segment]:
        del audio_path, language
        rows = await self._db.get_transcript_segments(tenant_id, call_id)
        return [
            Segment(
                speaker=r.speaker,
                start_ms=r.start_ms,
                end_ms=r.end_ms,
                text=r.text,
                confidence=r.confidence,
            )
            for r in rows
        ]
