from __future__ import annotations

import asyncio
from dataclasses import dataclass
from pathlib import Path
from typing import Protocol


@dataclass(frozen=True, slots=True)
class Segment:
    """Normalized timestamped transcript utterance produced by an STT adapter."""

    speaker: str
    start_ms: int
    end_ms: int
    text: str
    confidence: float | None = None


class Transcriber(Protocol):
    """Pluggable Hinglish/English speech-to-text adapter protocol."""

    async def transcribe(
        self,
        audio_path: Path | None,
        *,
        tenant_id: str,
        call_id: str,
        language: str,
    ) -> list[Segment]:
        """Return ordered transcript segments with millisecond timestamps."""
        ...


async def normalize_audio_ffmpeg(input_path: Path, output_path: Path) -> Path:
    """Standardize raw call audio to 16kHz, 16-bit signed linear PCM mono WAV via FFmpeg."""
    output_path.parent.mkdir(parents=True, exist_ok=True)
    proc = await asyncio.create_subprocess_exec(
        "ffmpeg",
        "-y",
        "-i",
        str(input_path),
        "-ar",
        "16000",
        "-ac",
        "1",
        "-sample_fmt",
        "s16",
        str(output_path),
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
    )
    _, stderr = await proc.communicate()
    if proc.returncode != 0:
        err_msg = stderr.decode("utf-8", errors="replace").strip()
        raise RuntimeError(f"ffmpeg normalization failed (exit={proc.returncode}): {err_msg}")
    return output_path
