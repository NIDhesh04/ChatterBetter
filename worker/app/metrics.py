from __future__ import annotations

from prometheus_client import CollectorRegistry, Counter, Histogram, generate_latest


class WorkerMetrics:
    """Prometheus metrics matching ARCHITECTURE.md Section 8."""

    def __init__(self, registry: CollectorRegistry | None = None) -> None:
        self.registry = registry or CollectorRegistry()
        self.qa_job_duration_seconds = Histogram(
            "chatterbetter_qa_job_duration_seconds",
            "Auto-QA worker job processing duration in seconds split by stage.",
            labelnames=("stage",),
            buckets=(0.05, 0.1, 0.25, 0.5, 1.0, 2.5, 5.0, 10.0, 30.0, 60.0),
            registry=self.registry,
        )
        self.dlq_routed_total = Counter(
            "chatterbetter_dlq_routed_total",
            "Total number of AI evaluation jobs routed to the DLQ after max retries.",
            registry=self.registry,
        )
        self.webhook_delivery_total = Counter(
            "chatterbetter_webhook_delivery_total",
            "Total outbound tenant webhook delivery attempts by terminal status.",
            labelnames=("status",),
            registry=self.registry,
        )

    def render_prometheus(self) -> bytes:
        return generate_latest(self.registry)
