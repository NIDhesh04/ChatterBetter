#!/usr/bin/env python3
"""Generate 2-speaker neural voice WAV files synced to gateway/internal/handlers/demo.go."""

from __future__ import annotations

import asyncio
import subprocess
import tempfile
from dataclasses import dataclass
from pathlib import Path

import edge_tts


@dataclass(frozen=True)
class Utterance:
    voice: str
    start_ms: int
    text: str


@dataclass(frozen=True)
class CallAudioSpec:
    filename: str
    duration_ms: int
    utterances: tuple[Utterance, ...]


CALL_SPECS: tuple[CallAudioSpec, ...] = (
    CallAudioSpec(
        filename="demo_hinglish_refund.wav",
        duration_ms=95000,
        utterances=(
            Utterance(
                voice="en-IN-PrabhatNeural",
                start_ms=500,
                text="Namaste, ChatterBetter Support mein aapka swagat hai. Main Aarav bol raha hoon, kaise madad kar sakta hoon?",
            ),
            Utterance(
                voice="hi-IN-MadhurNeural",
                start_ms=18400,
                text="Bhaiya mera order abhi tak dispatch nahi hua, refund chahiye.",
            ),
            Utterance(
                voice="en-IN-PrabhatNeural",
                start_ms=24100,
                text="Ji zaroor, kya aap apna order ID C B 8 8 4 1 confirm kar sakte hain taaki main status check kar sakoon?",
            ),
            Utterance(
                voice="en-IN-PrabhatNeural",
                start_ms=78000,
                text="Aapka priority refund process kar diya gaya hai, amount aapko soon mil jayega.",
            ),
        ),
    ),
    CallAudioSpec(
        filename="demo_saas_billing.wav",
        duration_ms=56000,
        utterances=(
            Utterance(
                voice="en-IN-NeerjaNeural",
                start_ms=1000,
                text="Thank you for calling billing support, my name is Meera. May I verify your account email or invoice ID?",
            ),
            Utterance(
                voice="en-US-AndrewNeural",
                start_ms=7000,
                text="Sure, it is I N V 4 0 2 9. We were billed twice for two seats.",
            ),
            Utterance(
                voice="en-IN-NeerjaNeural",
                start_ms=42000,
                text="I have voided the duplicate charge; the credit will reflect on your card within 3 to 5 business days.",
            ),
        ),
    ),
    CallAudioSpec(
        filename="demo_fintech_kyc.wav",
        duration_ms=76000,
        utterances=(
            Utterance(
                voice="en-IN-PrabhatNeural",
                start_ms=1200,
                text="Hello, calling for your KYC update. Tell me your registered mobile number right away.",
            ),
            Utterance(
                voice="en-IN-NeerjaNeural",
                start_ms=12000,
                text="Wait, why did you not disclose if this call is recorded before asking my details?",
            ),
            Utterance(
                voice="en-IN-PrabhatNeural",
                start_ms=64000,
                text="We will update your account shortly, thank you.",
            ),
        ),
    ),
)


async def synth_utterance(voice: str, text: str, out_mp3: Path) -> None:
    communicate = edge_tts.Communicate(text=text, voice=voice)
    await communicate.save(str(out_mp3))


def mix_call_wav(spec: CallAudioSpec, mp3_paths: list[Path], out_wav: Path) -> None:
    duration_sec = spec.duration_ms / 1000.0
    cmd: list[str] = [
        "ffmpeg",
        "-y",
        "-f",
        "lavfi",
        "-t",
        f"{duration_sec:.3f}",
        "-i",
        "anullsrc=r=16000:cl=mono",
    ]
    filter_parts: list[str] = []
    mix_labels: list[str] = ["[0:a]"]

    for idx, (utt, mp3) in enumerate(zip(spec.utterances, mp3_paths, strict=True), start=1):
        cmd.extend(["-i", str(mp3)])
        label = f"[a{idx}]"
        filter_parts.append(
            f"[{idx}:a]aresample=16000,pan=mono|c0=0.5*c0+0.5*c1,adelay={utt.start_ms}|{utt.start_ms}{label}"
        )
        mix_labels.append(label)

    filter_complex = ";".join(filter_parts) + (
        f";{''.join(mix_labels)}amix=inputs={len(mix_labels)}:duration=first:normalize=0,"
        "volume=1.8[out]"
    )

    cmd.extend(
        [
            "-filter_complex",
            filter_complex,
            "-map",
            "[out]",
            "-t",
            f"{duration_sec:.3f}",
            "-ar",
            "16000",
            "-ac",
            "1",
            "-sample_fmt",
            "s16",
            str(out_wav),
        ]
    )
    subprocess.run(cmd, check=True)


async def main() -> None:
    repo_root = Path(__file__).resolve().parent.parent
    out_dir = repo_root / "gateway" / "assets" / "demo"
    out_dir.mkdir(parents=True, exist_ok=True)

    with tempfile.TemporaryDirectory(prefix="cb-demo-tts-") as tmpdir:
        tmp = Path(tmpdir)
        for spec in CALL_SPECS:
            mp3s: list[Path] = []
            for idx, utt in enumerate(spec.utterances):
                mp3 = tmp / f"{spec.filename}.{idx}.mp3"
                await synth_utterance(utt.voice, utt.text, mp3)
                mp3s.append(mp3)
            out_wav = out_dir / spec.filename
            mix_call_wav(spec, mp3s, out_wav)
            print(f"Generated {out_wav} ({out_wav.stat().st_size} bytes)")


if __name__ == "__main__":
    asyncio.run(main())
