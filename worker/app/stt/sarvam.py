from __future__ import annotations

from pathlib import Path
from typing import Any

import httpx

from app.stt.base import Segment


class SarvamTranscriber:
    """Production STT adapter tailored for Indian 8kHz telephony Hinglish code-switching."""

    API_URL = "https://api.sarvam.ai/speech-to-text"

    def __init__(self, api_key: str, timeout_seconds: float = 60.0) -> None:
        self._api_key = api_key
        self._timeout = timeout_seconds

    async def transcribe(
        self,
        audio_path: Path | None,
        *,
        tenant_id: str,
        call_id: str,
        language: str,
    ) -> list[Segment]:
        del tenant_id, call_id
        if not self._api_key:
            raise RuntimeError("SARVAM_API_KEY is required when STT_PROVIDER=sarvam")
        if audio_path is None:
            raise ValueError("audio_path is required for SarvamTranscriber")

        lang_code = "hi-IN" if language in ("hi", "hi-en") else "en-IN"
        async with httpx.AsyncClient(timeout=self._timeout) as client:
            with audio_path.open("rb") as fh:
                resp = await client.post(
                    self.API_URL,
                    headers={"api-subscription-key": self._api_key},
                    data={
                        "model": "saarika:v2",
                        "language_code": lang_code,
                        "with_diarization": "true",
                    },
                    files={"file": (audio_path.name, fh, "audio/wav")},
                )
            resp.raise_for_status()
            body: dict[str, Any] = resp.json()

        diarized = body.get("diarized_transcript", {}).get("entries", [])
        if diarized:
            segments: list[Segment] = []
            for entry in diarized:
                start_ms = max(0, int(round(float(entry.get("start_time_seconds", 0.0)) * 1000)))
                end_ms = max(
                    start_ms, int(round(float(entry.get("end_time_seconds", 0.0)) * 1000))
                )
                raw_spk = str(entry.get("speaker_id", "")).lower()
                speaker = "agent" if raw_spk in ("0", "spk_0", "agent") else "customer"
                text = str(entry.get("transcript", "")).strip()
                if text:
                    segments.append(
                        Segment(
                            speaker=speaker,
                            start_ms=start_ms,
                            end_ms=end_ms,
                            text=text,
                            confidence=None,
                        )
                    )
            return segments

        transcript = str(body.get("transcript", "")).strip()
        if not transcript:
            return []
        return [Segment(speaker="unknown", start_ms=0, end_ms=1000, text=transcript)]
