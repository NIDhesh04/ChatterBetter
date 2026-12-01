from __future__ import annotations

import pytest
from pydantic import ValidationError

from app.qa.grader import MockRuleBasedGrader
from app.qa.metrics import compute_acoustic_metrics
from app.qa.schemas import (
    CriterionResult,
    RubricCriterion,
    ScorecardFindings,
    ScorecardFlag,
)
from app.stt.base import Segment


def test_pydantic_rejects_invalid_bounds() -> None:
    with pytest.raises(ValidationError):
        CriterionResult(
            criterion_id="c1",
            label="Verify",
            passed=True,
            score=30,
            max_score=25,
            evidence_start_ms=100,
            evidence_end_ms=200,
            rationale="Invalid score",
        )

    with pytest.raises(ValidationError):
        ScorecardFlag(
            type="compliance_miss",
            label="Missing SLA",
            severity="high",
            start_ms=5000,
            end_ms=3000,
        )


async def test_mock_rule_based_grader_hinglish_call() -> None:
    segments = [
        Segment(
            speaker="agent",
            start_ms=500,
            end_ms=5000,
            text="Namaste, ChatterBetter support mein welcome. Can you confirm order #CB-8841?",
        ),
        Segment(
            speaker="customer",
            start_ms=6000,
            end_ms=11000,
            text="Bhaiya mera order abhi tak dispatch nahi hua, refund chahiye.",
        ),
        Segment(
            speaker="agent",
            start_ms=12000,
            end_ms=17000,
            text="I understand your concern, priority refund is initiated and will arrive soon.",
        ),
    ]
    criteria = [
        RubricCriterion(
            criterion_id="verify_identity",
            label="Verified order ID",
            description="Confirm order ID",
            weight=30,
            mandatory_compliance=True,
        ),
        RubricCriterion(
            criterion_id="empathy_deescalation",
            label="Empathetic phrasing",
            description="Acknowledge frustration",
            weight=30,
            mandatory_compliance=False,
        ),
        RubricCriterion(
            criterion_id="sla_disclosure",
            label="Stated refund timeline clearly",
            description="State 3-5 business days",
            weight=20,
            mandatory_compliance=True,
        ),
        RubricCriterion(
            criterion_id="resolution_closure",
            label="Confirmed next steps",
            description="Confirm resolution",
            weight=20,
            mandatory_compliance=False,
        ),
    ]

    acoustic = compute_acoustic_metrics(segments)
    grader = MockRuleBasedGrader()
    findings, model_name = await grader.grade(
        segments=segments,
        criteria=criteria,
        acoustic_metrics=acoustic,
        language="hi-en",
    )

    assert model_name == MockRuleBasedGrader.MODEL_NAME
    validated = ScorecardFindings.model_validate(findings.model_dump())
    assert validated.overall_score == 80.0
    assert len(validated.criteria_results) == 4
    flag_types = {f.type for f in validated.flags}
    assert "compliance_miss" in flag_types
    assert "objection" in flag_types
    assert len(validated.sentiment.arc_points) == 3
