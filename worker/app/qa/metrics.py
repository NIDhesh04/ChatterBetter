from __future__ import annotations

from collections.abc import Sequence

from app.qa.schemas import AcousticMetrics
from app.stt.base import Segment


def _merged_talk_ms(intervals: list[tuple[int, int]]) -> int:
    if not intervals:
        return 0
    sorted_iv = sorted(intervals, key=lambda x: (x[0], x[1]))
    total = 0
    cur_start, cur_end = sorted_iv[0]
    for start, end in sorted_iv[1:]:
        if start <= cur_end:
            cur_end = max(cur_end, end)
        else:
            total += max(0, cur_end - cur_start)
            cur_start, cur_end = start, end
    total += max(0, cur_end - cur_start)
    return total


def compute_acoustic_metrics(segments: Sequence[Segment]) -> AcousticMetrics:
    """Compute exact talk-ratio, interruptions, and monologue metrics from timestamps."""
    ordered = sorted(segments, key=lambda s: (s.start_ms, s.end_ms))

    agent_intervals = [
        (s.start_ms, s.end_ms) for s in ordered if s.speaker == "agent" and s.end_ms > s.start_ms
    ]
    customer_intervals = [
        (s.start_ms, s.end_ms)
        for s in ordered
        if s.speaker == "customer" and s.end_ms > s.start_ms
    ]

    agent_talk_ms = _merged_talk_ms(agent_intervals)
    customer_talk_ms = _merged_talk_ms(customer_intervals)
    total_talk_ms = agent_talk_ms + customer_talk_ms

    ratio = round(agent_talk_ms / total_talk_ms, 4) if total_talk_ms > 0 else 0.0
    ratio = min(1.0, max(0.0, ratio))

    interruption_count = 0
    dialogue = [s for s in ordered if s.speaker in ("agent", "customer")]
    for prev, curr in zip(dialogue, dialogue[1:], strict=False):
        if curr.speaker != prev.speaker and curr.start_ms < prev.end_ms:
            interruption_count += 1

    longest_monologue_ms = 0
    current_mono_start: int | None = None
    current_mono_end = 0
    for seg in dialogue:
        if seg.speaker == "agent":
            if current_mono_start is None:
                current_mono_start = seg.start_ms
                current_mono_end = seg.end_ms
            elif seg.start_ms - current_mono_end <= 1500:
                current_mono_end = max(current_mono_end, seg.end_ms)
            else:
                longest_monologue_ms = max(
                    longest_monologue_ms, max(0, current_mono_end - current_mono_start)
                )
                current_mono_start = seg.start_ms
                current_mono_end = seg.end_ms
        else:
            if current_mono_start is not None:
                longest_monologue_ms = max(
                    longest_monologue_ms, max(0, current_mono_end - current_mono_start)
                )
                current_mono_start = None

    if current_mono_start is not None:
        longest_monologue_ms = max(
            longest_monologue_ms, max(0, current_mono_end - current_mono_start)
        )

    return AcousticMetrics(
        agent_talk_ms=agent_talk_ms,
        customer_talk_ms=customer_talk_ms,
        talk_to_listen_ratio=ratio,
        interruption_count=interruption_count,
        longest_monologue_ms=longest_monologue_ms,
    )
