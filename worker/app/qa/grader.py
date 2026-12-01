from __future__ import annotations

import json
import re
from collections.abc import Sequence
from typing import Any, Protocol

import httpx

from app.config import Settings
from app.qa.schemas import (
    AcousticMetrics,
    CriterionResult,
    RubricCriterion,
    ScorecardFindings,
    ScorecardFlag,
    ScorecardSentiment,
    SentimentArcPoint,
    SentimentLabel,
)
from app.stt.base import Segment


class RubricGrader(Protocol):
    """Grades timestamped call segments against a tenant QA rubric."""

    async def grade(
        self,
        *,
        segments: Sequence[Segment],
        criteria: Sequence[RubricCriterion],
        acoustic_metrics: AcousticMetrics,
        language: str,
    ) -> tuple[ScorecardFindings, str]:
        """Return validated ScorecardFindings and the model name used."""
        ...


_IDENTITY_RE = re.compile(
    r"\b(order|id|phone|mobile|number|account|invoice|verify|confirm|kyc|#)\b", re.I
)
_SLA_RE = re.compile(
    r"\b(\d+\s*(to|-)?\s*\d*\s*(business\s*)?(days?|hours?|mins?|minutes?)|within\s+\d+|sla)\b",
    re.I,
)
_EMPATHY_RE = re.compile(
    r"\b(sorry|apologize|understand|zaroor|maaf|chinta|help|assist|welcome|namaste|thank)\b",
    re.I,
)
_CLOSURE_RE = re.compile(
    r"\b(resolved|initiated|processed|confirmed|anything\s+else|kar\s+diya|mil\s+jayega|thank\s+you)\b",
    re.I,
)
_OBJECTION_RE = re.compile(
    r"\b(refund|escalat|cancel|delay|late|nahi\s+hua|problem|issue|charge|twice|complaint)\b",
    re.I,
)
_NEGATIVE_RE = re.compile(
    r"\b(refund|escalat|angry|frustrat|nahi|delay|problem|twice|why|never|miss|bad)\b",
    re.I,
)
_POSITIVE_RE = re.compile(
    r"\b(thank|resolved|great|happy|zaroor|help|welcome|credit|confirmed|mil\s+jayega)\b",
    re.I,
)


def _match_segment(segments: Sequence[Segment], pattern: re.Pattern[str]) -> Segment | None:
    for seg in segments:
        if pattern.search(seg.text):
            return seg
    return None


def _segment_sentiment(text: str) -> float:
    neg = len(_NEGATIVE_RE.findall(text))
    pos = len(_POSITIVE_RE.findall(text))
    raw = (pos - neg) * 0.35
    return round(min(1.0, max(-1.0, raw)), 2)


class MockRuleBasedGrader:
    """Deterministic zero-cost Auto-QA grader for local dev, Demo Mode, and CI."""

    MODEL_NAME = "mock-rule-based-v1"

    async def grade(
        self,
        *,
        segments: Sequence[Segment],
        criteria: Sequence[RubricCriterion],
        acoustic_metrics: AcousticMetrics,
        language: str,
    ) -> tuple[ScorecardFindings, str]:
        del language
        ordered = sorted(segments, key=lambda s: (s.start_ms, s.end_ms))
        fallback_start = ordered[0].start_ms if ordered else 0
        fallback_end = ordered[0].end_ms if ordered else 1000
        agent_segs = [s for s in ordered if s.speaker == "agent"] or list(ordered)
        customer_segs = [s for s in ordered if s.speaker == "customer"] or list(ordered)

        criteria_results: list[CriterionResult] = []
        flags: list[ScorecardFlag] = []

        for crit in criteria:
            cid = crit.criterion_id.lower()
            matched: Segment | None = None
            passed = False
            rationale = ""

            if "identity" in cid or "verify" in cid or "kyc" in cid:
                matched = _match_segment(ordered, _IDENTITY_RE)
                passed = matched is not None
                rationale = (
                    "Verified customer identifier during conversation."
                    if passed
                    else "No explicit customer identity or order verification found."
                )
            elif "sla" in cid or "timeline" in cid or "disclosure" in cid or "consent" in cid:
                matched = _match_segment(agent_segs, _SLA_RE)
                passed = matched is not None
                rationale = (
                    "Agent explicitly disclosed expected resolution timeline or policy."
                    if passed
                    else "Agent omitted specific SLA timeline or mandatory disclosure."
                )
            elif "empathy" in cid or "deescalat" in cid:
                matched = _match_segment(agent_segs, _EMPATHY_RE)
                passed = matched is not None
                rationale = (
                    "Agent used empathetic and reassuring phrasing."
                    if passed
                    else "No explicit empathy acknowledgment detected."
                )
            elif "closure" in cid or "resolution" in cid or "next" in cid:
                matched = _match_segment(agent_segs, _CLOSURE_RE)
                passed = matched is not None
                rationale = (
                    "Agent confirmed resolution and next steps before closing."
                    if passed
                    else "Closing confirmation of next steps was missing."
                )
            else:
                matched = agent_segs[0] if agent_segs else (ordered[0] if ordered else None)
                passed = len(ordered) > 0
                rationale = (
                    "Evaluated against conversation transcript."
                    if passed
                    else "Insufficient transcript evidence."
                )

            ev_seg = matched or (agent_segs[0] if agent_segs else None)
            ev_start = ev_seg.start_ms if ev_seg else fallback_start
            ev_end = ev_seg.end_ms if ev_seg else fallback_end
            score = float(crit.weight) if passed else 0.0

            criteria_results.append(
                CriterionResult(
                    criterion_id=crit.criterion_id,
                    label=crit.label,
                    passed=passed,
                    score=score,
                    max_score=float(crit.weight),
                    evidence_start_ms=ev_start,
                    evidence_end_ms=ev_end,
                    rationale=rationale,
                )
            )

            if not passed and crit.mandatory_compliance:
                flags.append(
                    ScorecardFlag(
                        type="compliance_miss",
                        label=f"Missed: {crit.label}",
                        severity="high" if crit.weight >= 25 else "medium",
                        start_ms=ev_start,
                        end_ms=ev_end,
                    )
                )

        if obj_seg := _match_segment(customer_segs, _OBJECTION_RE):
            flags.append(
                ScorecardFlag(
                    type="objection",
                    label="Customer Objection / Escalation",
                    severity="high",
                    start_ms=obj_seg.start_ms,
                    end_ms=obj_seg.end_ms,
                )
            )

        if coach_seg := _match_segment(agent_segs, _SLA_RE):
            flags.append(
                ScorecardFlag(
                    type="coaching_moment",
                    label="Clear SLA Communication",
                    severity="low",
                    start_ms=coach_seg.start_ms,
                    end_ms=coach_seg.end_ms,
                )
            )

        arc_points = [
            SentimentArcPoint(time_ms=seg.start_ms, score=_segment_sentiment(seg.text))
            for seg in ordered
        ]
        if not arc_points:
            arc_points = [SentimentArcPoint(time_ms=0, score=0.0)]

        avg_sent = sum(p.score for p in arc_points) / len(arc_points)
        first_score = arc_points[0].score
        last_score = arc_points[-1].score

        overall_sent: SentimentLabel
        if first_score < -0.15 and last_score > 0.1:
            overall_sent = "mixed"
            trajectory = "negative_to_positive"
        elif first_score < -0.15 and last_score >= -0.15:
            overall_sent = "mixed"
            trajectory = "negative_to_neutral"
        elif avg_sent >= 0.25:
            overall_sent = "positive"
            trajectory = "positive_steady"
        elif avg_sent <= -0.2:
            overall_sent = "negative"
            trajectory = "negative_flat"
        else:
            overall_sent = "neutral"
            trajectory = "neutral_steady"

        overall_score = round(sum(c.score for c in criteria_results), 2)
        overall_score = min(100.0, max(0.0, overall_score))

        passed_count = sum(1 for c in criteria_results if c.passed)
        summary = (
            f"Evaluated {len(ordered)} transcript turns against {len(criteria_results)} rubric "
            f"criteria ({passed_count}/{len(criteria_results)} passed); overall sentiment was "
            f"{overall_sent}."
        )

        findings = ScorecardFindings(
            overall_score=overall_score,
            sentiment=ScorecardSentiment(
                overall=overall_sent,
                trajectory=trajectory,
                arc_points=arc_points,
            ),
            summary=summary,
            metrics=acoustic_metrics,
            criteria_results=criteria_results,
            flags=flags,
        )
        return findings, self.MODEL_NAME


class OpenAILLMGrader:
    """Structured JSON LLM Auto-QA grader validated with Pydantic v2."""

    API_URL = "https://api.openai.com/v1/chat/completions"

    def __init__(self, api_key: str, model: str = "gpt-4o-mini") -> None:
        self._api_key = api_key
        self._model = model

    async def grade(
        self,
        *,
        segments: Sequence[Segment],
        criteria: Sequence[RubricCriterion],
        acoustic_metrics: AcousticMetrics,
        language: str,
    ) -> tuple[ScorecardFindings, str]:
        if not self._api_key:
            raise RuntimeError("OPENAI_API_KEY is required when LLM_PROVIDER=openai")

        transcript_payload = [
            {
                "speaker": s.speaker,
                "start_ms": s.start_ms,
                "end_ms": s.end_ms,
                "text": s.text,
            }
            for s in segments
        ]
        criteria_payload = [c.model_dump() for c in criteria]

        system_prompt = (
            "You are a contact-center Auto-QA evaluator for English and Hinglish calls. "
            "Return ONLY valid JSON matching the exact schema: "
            "{overall_score, sentiment:{overall,trajectory,arc_points:[{time_ms,score}]}, "
            "summary, metrics, criteria_results:[{criterion_id,label,passed,score,max_score,"
            "evidence_start_ms,evidence_end_ms,rationale}], flags:[{type,label,severity,"
            "start_ms,end_ms}]}. Cite exact start_ms and end_ms from the transcript."
        )
        user_prompt = json.dumps(
            {
                "language": language,
                "metrics": acoustic_metrics.model_dump(),
                "rubric_criteria": criteria_payload,
                "transcript_segments": transcript_payload,
            }
        )

        async with httpx.AsyncClient(timeout=45.0) as client:
            resp = await client.post(
                self.API_URL,
                headers={"Authorization": f"Bearer {self._api_key}"},
                json={
                    "model": self._model,
                    "temperature": 0.1,
                    "response_format": {"type": "json_object"},
                    "messages": [
                        {"role": "system", "content": system_prompt},
                        {"role": "user", "content": user_prompt},
                    ],
                },
            )
            resp.raise_for_status()
            data: dict[str, Any] = resp.json()

        raw_content = data["choices"][0]["message"]["content"]
        parsed = json.loads(raw_content)
        # Preserve deterministic acoustic math computed prior to LLM invocation.
        parsed["metrics"] = acoustic_metrics.model_dump()
        findings = ScorecardFindings.model_validate(parsed)
        return findings, self._model


def build_grader(settings: Settings) -> RubricGrader:
    if settings.llm_provider.lower() == "openai" and settings.openai_api_key:
        return OpenAILLMGrader(api_key=settings.openai_api_key, model=settings.openai_model)
    return MockRuleBasedGrader()
