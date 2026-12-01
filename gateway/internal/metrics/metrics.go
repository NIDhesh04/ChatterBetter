package metrics

import (
	"net/http"

	"github.com/prometheus/client_golang/prometheus"
	"github.com/prometheus/client_golang/prometheus/collectors"
	"github.com/prometheus/client_golang/prometheus/promhttp"
)

// Metrics holds Prometheus metrics specified in ARCHITECTURE.md Section 8.
type Metrics struct {
	Registry                *prometheus.Registry
	WSActiveStreams         prometheus.Gauge
	WSAckLatencyMs          prometheus.Histogram
	RateLimitRejections     prometheus.Counter
	OutboxLagSeconds        prometheus.Gauge
}

// NewMetrics initializes and registers all ChatterBetter gateway Prometheus metrics
// on an isolated registry so concurrent test servers never collide.
func NewMetrics() *Metrics {
	reg := prometheus.NewRegistry()
	reg.MustRegister(
		collectors.NewGoCollector(),
		collectors.NewProcessCollector(collectors.ProcessCollectorOpts{}),
	)

	wsActiveStreams := prometheus.NewGauge(prometheus.GaugeOpts{
		Name: "chatterbetter_ws_active_streams",
		Help: "Current number of active live audio/transcript WebSocket streams.",
	})
	wsAckLatencyMs := prometheus.NewHistogram(prometheus.HistogramOpts{
		Name:    "chatterbetter_ws_ack_latency_ms",
		Help:    "Chunk ingestion-to-ack latency in milliseconds.",
		Buckets: []float64{1, 2, 5, 10, 20, 35, 50, 100, 250},
	})
	rateLimitRejections := prometheus.NewCounter(prometheus.CounterOpts{
		Name: "chatterbetter_rate_limit_rejections_total",
		Help: "Total number of HTTP/WebSocket requests rejected due to per-tenant rate limits.",
	})
	outboxLagSeconds := prometheus.NewGauge(prometheus.GaugeOpts{
		Name: "chatterbetter_outbox_lag_seconds",
		Help: "Age in seconds of the oldest pending outbox_events row.",
	})

	reg.MustRegister(wsActiveStreams, wsAckLatencyMs, rateLimitRejections, outboxLagSeconds)

	return &Metrics{
		Registry:            reg,
		WSActiveStreams:     wsActiveStreams,
		WSAckLatencyMs:      wsAckLatencyMs,
		RateLimitRejections: rateLimitRejections,
		OutboxLagSeconds:    outboxLagSeconds,
	}
}

// Handler serves Prometheus metrics in text exposition format.
func (m *Metrics) Handler() http.Handler {
	return promhttp.HandlerFor(m.Registry, promhttp.HandlerOpts{
		EnableOpenMetrics: true,
	})
}
