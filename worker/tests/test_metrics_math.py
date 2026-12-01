from __future__ import annotations

from app.qa.metrics import compute_acoustic_metrics
from app.stt.base import Segment


def test_deterministic_talk_ratio_and_interruptions() -> None:
    segments = [
        Segment(speaker="agent", start_ms=0, end_ms=4000, text="Hello, how can I help?"),
        Segment(speaker="customer", start_ms=3500, end_ms=9500, text="My order is delayed."),
        Segment(speaker="agent", start_ms=10000, end_ms=12000, text="Let me check."),
        Segment(speaker="agent", start_ms=12500, end_ms=16500, text="I initiated your refund."),
    ]
    metrics = compute_acoustic_metrics(segments)

    # Agent: 4000 + 2000 + 4000 = 10000ms; Customer: 6000ms; Ratio = 10000/16000 = 0.625
    assert metrics.agent_talk_ms == 10000
    assert metrics.customer_talk_ms == 6000
    assert metrics.talk_to_listen_ratio == 0.625
    # Customer started at 3500ms while agent spoke until 4000ms -> 1 interruption
    assert metrics.interruption_count == 1
    # Consecutive agent turns 10000..12000 and 12500..16500 (500ms gap) = 6500ms monologue
    assert metrics.longest_monologue_ms == 6500


def test_zero_segments_returns_zero_metrics() -> None:
    metrics = compute_acoustic_metrics([])
    assert metrics.agent_talk_ms == 0
    assert metrics.customer_talk_ms == 0
    assert metrics.talk_to_listen_ratio == 0.0
    assert metrics.interruption_count == 0
    assert metrics.longest_monologue_ms == 0
