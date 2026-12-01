from __future__ import annotations

from typing import Literal

from pydantic import BaseModel, Field, model_validator

SentimentLabel = Literal["positive", "neutral", "mixed", "negative"]
FlagType = Literal["compliance_miss", "objection", "coaching_moment"]
FlagSeverity = Literal["low", "medium", "high"]


class RubricCriterion(BaseModel):
    criterion_id: str = Field(min_length=1)
    label: str = Field(min_length=1)
    description: str = ""
    weight: int = Field(gt=0, le=100)
    mandatory_compliance: bool = False


class SentimentArcPoint(BaseModel):
    time_ms: int = Field(ge=0)
    score: float = Field(ge=-1.0, le=1.0)


class ScorecardSentiment(BaseModel):
    overall: SentimentLabel
    trajectory: str = Field(min_length=1)
    arc_points: list[SentimentArcPoint] = Field(default_factory=list)


class AcousticMetrics(BaseModel):
    agent_talk_ms: int = Field(ge=0)
    customer_talk_ms: int = Field(ge=0)
    talk_to_listen_ratio: float = Field(ge=0.0, le=1.0)
    interruption_count: int = Field(ge=0)
    longest_monologue_ms: int = Field(ge=0)


class CriterionResult(BaseModel):
    criterion_id: str = Field(min_length=1)
    label: str = Field(min_length=1)
    passed: bool
    score: float = Field(ge=0.0)
    max_score: float = Field(gt=0.0)
    evidence_start_ms: int = Field(ge=0)
    evidence_end_ms: int = Field(ge=0)
    rationale: str = Field(min_length=1)

    @model_validator(mode="after")
    def validate_bounds(self) -> CriterionResult:
        if self.score > self.max_score:
            raise ValueError(f"score ({self.score}) cannot exceed max_score ({self.max_score})")
        if self.evidence_end_ms < self.evidence_start_ms:
            raise ValueError("evidence_end_ms must be >= evidence_start_ms")
        return self


class ScorecardFlag(BaseModel):
    type: FlagType
    label: str = Field(min_length=1)
    severity: FlagSeverity
    start_ms: int = Field(ge=0)
    end_ms: int = Field(ge=0)

    @model_validator(mode="after")
    def validate_timestamps(self) -> ScorecardFlag:
        if self.end_ms < self.start_ms:
            raise ValueError("flag end_ms must be >= start_ms")
        return self


class ScorecardFindings(BaseModel):
    overall_score: float = Field(ge=0.0, le=100.0)
    sentiment: ScorecardSentiment
    summary: str = Field(min_length=1)
    metrics: AcousticMetrics
    criteria_results: list[CriterionResult] = Field(min_length=1)
    flags: list[ScorecardFlag] = Field(default_factory=list)
