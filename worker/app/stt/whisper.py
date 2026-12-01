from __future__ import annotations

import asyncio
import math
from pathlib import Path
from typing import Any

from app.stt.base import Segment


class FasterWhisperTranscriber:
    """Local Faster-Whisper STT adapter with word/segment timestamps."""

    def __init__(self, model_size: str = "base", device: str = "cpu") -> None:
        self._model_size = model_size
        self._device = device
        self._model: Any | None = None

    def _get_model(self) -> Any:
        if self._model is None:
            from faster_whisper import WhisperModel

            self._model = WhisperModel(self._model_size, device=self._device, compute_type="int8")
        return self._model

    async def transcribe(
        self,
        audio_path: Path | None,
        *,
        tenant_id: str,
        call_id: str,
        language: str,
    ) -> list[Segment]:
        del tenant_id, call_id
        if audio_path is None:
            raise ValueError("audio_path is required for FasterWhisperTranscriber")

        normalized_lang = language.lower().strip()
        if normalized_lang == "hi":
            lang_hint: str | None = "hi"
        elif normalized_lang == "en":
            lang_hint = "en"
        else:
            # Let Whisper auto-detect for code-mixed Hinglish (hi-en) or other locales
            lang_hint = None
        return await asyncio.to_thread(self._transcribe_sync, audio_path, lang_hint)

    def _transcribe_sync(self, audio_path: Path, lang_hint: str | None) -> list[Segment]:
        model = self._get_model()
        raw_segments, _ = model.transcribe(
            str(audio_path),
            language=lang_hint,
            word_timestamps=True,
            vad_filter=True,
        )
        segments: list[Segment] = []
        for idx, seg in enumerate(raw_segments):
            start_ms = max(0, int(round(float(seg.start) * 1000)))
            end_ms = max(start_ms, int(round(float(seg.end) * 1000)))
            speaker = "agent" if idx % 2 == 0 else "customer"
            avg_logprob = getattr(seg, "avg_logprob", None)
            confidence = (
                min(1.0, max(0.0, math.exp(float(avg_logprob))))
                if avg_logprob is not None
                else None
            )
            text = str(seg.text).strip()
            if text:
                segments.append(
                    Segment(
                        speaker=speaker,
                        start_ms=start_ms,
                        end_ms=end_ms,
                        text=text,
                        confidence=round(confidence, 4) if confidence is not None else None,
                    )
                )
        return segments
