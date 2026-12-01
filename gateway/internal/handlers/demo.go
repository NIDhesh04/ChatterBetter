package handlers

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"time"

	demoassets "github.com/chatterbetter/chatterbetter/gateway/assets/demo"
	"github.com/chatterbetter/chatterbetter/gateway/internal/middleware"
	"github.com/chatterbetter/chatterbetter/gateway/internal/repository"
	"github.com/chatterbetter/chatterbetter/gateway/internal/repository/sqlcgen"
	"github.com/chatterbetter/chatterbetter/gateway/internal/storage"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

const (
	DemoAPIKeySecret = "cb_live_demo_chatterbetter_sandbox_2026"
	DemoTenantName   = "ChatterBetter Sandbox Demo"
	DemoRateLimitRPM = int32(120)
)

var (
	DemoTenantID          = uuid.MustParse("11111111-2222-3333-4444-555555555555")
	DemoAPIKeyID          = uuid.MustParse("22222222-3333-4444-8555-666666666666")
	DemoRubricID          = uuid.MustParse("6f9619ff-8b86-d011-b42d-00c04fc964ff")
	DemoCallHinglishID    = uuid.MustParse("3fa85f64-5717-4562-b3fc-2c963f66afa6")
	DemoCallBillingID     = uuid.MustParse("4ba96a75-6828-4673-84ad-3d074a77bfb7")
	DemoCallFintechID     = uuid.MustParse("5cb07b86-7939-4784-95be-4e185b88c0c8")
	DemoCallFailedID      = uuid.MustParse("99999999-8888-4777-8666-555555555555")
	DemoWebhookEndpointID = uuid.MustParse("9a1b2c3d-4e5f-4a7b-8c9d-0e1f2a3b4c5d")
	DemoDeliverySuccessID = uuid.MustParse("c0d1e2f3-a4b5-4c6d-8e8f-9a0b1c2d3e4f")
	DemoDeliveryFailedID  = uuid.MustParse("d1e2f3a4-b5c6-4d7e-8f9a-0b1c2d3e4f5a")
	DemoDLQJobID          = uuid.MustParse("f4a5b6c7-d8e9-4f0a-8b2c-3d4e5f6a7b8c")
)

type demoCallSeedSpec struct {
	ID           uuid.UUID
	AudioFile    string
	ExternalRef  string
	Title        string
	AgentName    string
	Language     string
	DurationMs   int32
	TalkRatio    float64
	OverallScore float64
	Sentiment    string
	Summary      string
	Segments     []struct {
		ID      uuid.UUID
		SeqID   int32
		Speaker string
		StartMs int32
		EndMs   int32
		Text    string
	}
	Findings map[string]any
}

// SeedDemoData idempotently populates the sandbox tenant, API key, active rubric,
// 3 completed calls (with MinIO WAV audio, segments, scorecards), 1 failed call + DLQ job,
// and 2 webhook delivery records.
func SeedDemoData(ctx context.Context, store *repository.Store, objStorage storage.ObjectStorage, logger *slog.Logger) error {
	if logger == nil {
		logger = slog.Default()
	}

	_, err := store.UpsertDemoTenant(ctx, sqlcgen.UpsertDemoTenantParams{
		ID:           DemoTenantID,
		Name:         DemoTenantName,
		RateLimitRpm: DemoRateLimitRPM,
	})
	if err != nil && !errors.Is(err, pgx.ErrNoRows) {
		return err
	}

	if err := store.UpsertDemoAPIKey(ctx, sqlcgen.UpsertDemoAPIKeyParams{
		ID:        DemoAPIKeyID,
		TenantID:  DemoTenantID,
		Name:      "Demo Sandbox Key",
		KeyPrefix: DemoAPIKeySecret[:12],
		KeyHash:   middleware.HashAPIKey(DemoAPIKeySecret),
	}); err != nil {
		return err
	}

	rubricCriteria, _ := json.Marshal([]rubricCriterionDTO{
		{
			CriterionID:         "verify_identity",
			Label:               "Verified customer phone or order ID",
			Description:         "Agent confirms customer order ID or registered phone before sharing account details.",
			Weight:              25,
			MandatoryCompliance: true,
		},
		{
			CriterionID:         "empathy_deescalation",
			Label:               "Acknowledged frustration empathetically",
			Description:         "Agent uses calm, respectful Hinglish/English phrasing and acknowledges delay.",
			Weight:              30,
			MandatoryCompliance: false,
		},
		{
			CriterionID:         "sla_disclosure",
			Label:               "Stated refund or resolution timeline clearly",
			Description:         "Agent explicitly states exact SLA business days.",
			Weight:              20,
			MandatoryCompliance: true,
		},
		{
			CriterionID:         "resolution_closure",
			Label:               "Confirmed next steps and ticket closure",
			Description:         "Agent summarizes action taken and asks if anything else is needed.",
			Weight:              25,
			MandatoryCompliance: false,
		},
	})
	if err := store.UpsertDemoRubric(ctx, sqlcgen.UpsertDemoRubricParams{
		ID:           DemoRubricID,
		TenantID:     DemoTenantID,
		Name:         "India E-Commerce & Fintech QA",
		Version:      1,
		CriteriaJson: rubricCriteria,
		IsActive:     true,
	}); err != nil {
		return err
	}

	completedAt := time.Now().UTC().Add(-10 * time.Minute)
	specs := buildDemoCallSpecs()

	for _, spec := range specs {
		audioKey := "tenants/" + DemoTenantID.String() + "/calls/" + spec.ID.String() + ".wav"
		if objStorage != nil {
			wav, readErr := demoassets.Files.ReadFile(spec.AudioFile)
			if readErr != nil {
				logger.Warn("demo_audio_read_failed", slog.String("file", spec.AudioFile), slog.String("error", readErr.Error()))
			} else if upErr := objStorage.PutAudio(ctx, audioKey, bytes.NewReader(wav), int64(len(wav)), "audio/wav"); upErr != nil {
				logger.Warn("demo_audio_upload_failed", slog.String("call_id", spec.ID.String()), slog.String("error", upErr.Error()))
			}
		}

		extRef := spec.ExternalRef
		dur := spec.DurationMs
		ratio := spec.TalkRatio
		score := spec.OverallScore
		if err := store.UpsertDemoCall(ctx, sqlcgen.UpsertDemoCallParams{
			ID:             spec.ID,
			TenantID:       DemoTenantID,
			ExternalRef:    &extRef,
			AgentName:      spec.AgentName,
			Language:       spec.Language,
			Status:         "completed",
			AudioObjectKey: &audioKey,
			DurationMs:     &dur,
			TalkRatio:      &ratio,
			OverallScore:   &score,
			CompletedAt:    &completedAt,
		}); err != nil {
			return err
		}

		for _, seg := range spec.Segments {
			conf := 0.95
			if err := store.UpsertDemoSegment(ctx, sqlcgen.UpsertDemoSegmentParams{
				ID:         seg.ID,
				CallID:     spec.ID,
				TenantID:   DemoTenantID,
				SeqID:      seg.SeqID,
				Speaker:    seg.Speaker,
				StartMs:    seg.StartMs,
				EndMs:      seg.EndMs,
				Text:       seg.Text,
				Confidence: &conf,
			}); err != nil {
				return err
			}
		}

		findingsBytes, _ := json.Marshal(spec.Findings)
		if err := store.UpsertDemoScorecard(ctx, sqlcgen.UpsertDemoScorecardParams{
			ID:             uuid.NewSHA1(uuid.NameSpaceOID, []byte("scorecard:"+spec.ID.String())),
			CallID:         spec.ID,
			TenantID:       DemoTenantID,
			RubricID:       DemoRubricID,
			IdempotencyKey: spec.ID.String() + ":v1",
			OverallScore:   spec.OverallScore,
			Sentiment:      spec.Sentiment,
			Summary:        spec.Summary,
			FindingsJson:   findingsBytes,
			ModelName:      "demo-seeded-v1",
			ProcessingMs:   1420,
		}); err != nil {
			return err
		}
	}

	// Failed call + DLQ job for Ops Console demonstration (with pre-seeded segments so Retry completes cleanly)
	failedRef := "DEMO-DLQ-FAILED"
	failedDur := int32(62000)
	failedAudioKey := "tenants/" + DemoTenantID.String() + "/calls/" + DemoCallFailedID.String() + ".wav"
	if err := store.UpsertDemoCall(ctx, sqlcgen.UpsertDemoCallParams{
		ID:             DemoCallFailedID,
		TenantID:       DemoTenantID,
		ExternalRef:    &failedRef,
		AgentName:      "Rohan Verma",
		Language:       "hi-en",
		Status:         "failed",
		AudioObjectKey: &failedAudioKey,
		DurationMs:     &failedDur,
	}); err != nil {
		return err
	}

	failedConf := 0.94
	for _, seg := range []struct {
		id      uuid.UUID
		seq     int32
		speaker string
		start   int32
		end     int32
		text    string
	}{
		{uuid.MustParse("00000004-0001-4000-8000-000000000001"), 1, "agent", 500, 5000, "Namaste, ChatterBetter support. Can you confirm your order ID #CB-9102?"},
		{uuid.MustParse("00000004-0001-4000-8000-000000000002"), 2, "customer", 6000, 12500, "Mera order delay ho gaya hai, please refund within 3 to 5 business days confirm karein."},
	} {
		if err := store.UpsertDemoSegment(ctx, sqlcgen.UpsertDemoSegmentParams{
			ID:         seg.id,
			CallID:     DemoCallFailedID,
			TenantID:   DemoTenantID,
			SeqID:      seg.seq,
			Speaker:    seg.speaker,
			StartMs:    seg.start,
			EndMs:      seg.end,
			Text:       seg.text,
			Confidence: &failedConf,
		}); err != nil {
			return err
		}
	}

	dlqPayload, _ := json.Marshal(map[string]any{
		"event_id":           uuid.NewSHA1(uuid.NameSpaceOID, []byte("dlq-evt")),
		"idempotency_key":    DemoCallFailedID.String() + ":v1",
		"tenant_id":          DemoTenantID,
		"call_id":            DemoCallFailedID,
		"rubric_id":          DemoRubricID,
		"audio_object_key":   failedAudioKey,
		"has_pre_transcript": true,
		"attempt":            4,
	})
	if err := store.UpsertDemoDLQJob(ctx, sqlcgen.UpsertDemoDLQJobParams{
		ID:              DemoDLQJobID,
		TenantID:        DemoTenantID,
		CallID:          &DemoCallFailedID,
		StreamMessageID: "1796123400123-0",
		Payload:         dlqPayload,
		ErrorMessage:    "LLM upstream rate limit (429) exceeded after 4 attempts",
		Attempts:        4,
	}); err != nil {
		return err
	}

	if err := store.UpsertDemoWebhookEndpoint(ctx, sqlcgen.UpsertDemoWebhookEndpointParams{
		ID:            DemoWebhookEndpointID,
		TenantID:      DemoTenantID,
		Url:           "https://hooks.chatterbetter.example/demo-receiver",
		SigningSecret: "cb_sig_demo_chatterbetter_secret_8f2a",
		IsActive:      true,
	}); err != nil {
		return err
	}

	okStatus := int32(200)
	okLatency := int32(142)
	okPayload, _ := json.Marshal(map[string]any{
		"event":         "call.scored",
		"call_id":       DemoCallBillingID,
		"overall_score": 92,
	})
	if err := store.UpsertDemoWebhookDelivery(ctx, sqlcgen.UpsertDemoWebhookDeliveryParams{
		ID:         DemoDeliverySuccessID,
		TenantID:   DemoTenantID,
		EndpointID: DemoWebhookEndpointID,
		CallID:     &DemoCallBillingID,
		EventType:  "call.scored",
		Payload:    okPayload,
		HttpStatus: &okStatus,
		LatencyMs:  &okLatency,
		Attempt:    1,
		Status:     "delivered",
	}); err != nil {
		return err
	}

	failStatus := int32(500)
	failLatency := int32(412)
	failPayload, _ := json.Marshal(map[string]any{
		"event":         "call.scored",
		"call_id":       DemoCallHinglishID,
		"overall_score": 78,
	})
	if err := store.UpsertDemoWebhookDelivery(ctx, sqlcgen.UpsertDemoWebhookDeliveryParams{
		ID:         DemoDeliveryFailedID,
		TenantID:   DemoTenantID,
		EndpointID: DemoWebhookEndpointID,
		CallID:     &DemoCallHinglishID,
		EventType:  "call.scored",
		Payload:    failPayload,
		HttpStatus: &failStatus,
		LatencyMs:  &failLatency,
		Attempt:    1,
		Status:     "failed",
	}); err != nil {
		return err
	}

	logger.Info("demo_seed_completed", slog.String("tenant_id", DemoTenantID.String()))
	return nil
}

func (s *Server) handleDemoSession(w http.ResponseWriter, r *http.Request) {
	if !s.cfg.SeedDemoData {
		middleware.WriteError(w, r, http.StatusForbidden, "DEMO_MODE_DISABLED", "demo mode is disabled on this gateway")
		return
	}

	if err := SeedDemoData(r.Context(), s.store, s.storage, s.logger); err != nil {
		middleware.WriteError(w, r, http.StatusInternalServerError, "INTERNAL_ERROR", "failed to prepare demo session")
		return
	}

	titles := map[uuid.UUID]string{
		DemoCallHinglishID: "Hinglish E-Commerce Refund Escalation",
		DemoCallBillingID:  "English SaaS Billing Inquiry",
		DemoCallFintechID:  "Fintech Compliance Call (Flagged Miss)",
	}

	rows, err := s.store.ListDemoSeededCalls(r.Context(), DemoTenantID)
	if err != nil {
		middleware.WriteError(w, r, http.StatusInternalServerError, "INTERNAL_ERROR", "failed to load seeded demo calls")
		return
	}

	seededCalls := make([]map[string]any, 0, 3)
	for _, row := range rows {
		title, ok := titles[row.ID]
		if !ok {
			continue
		}
		score := 0.0
		if row.OverallScore != nil {
			score = *row.OverallScore
		}
		seededCalls = append(seededCalls, map[string]any{
			"id":            row.ID,
			"title":         title,
			"language":      row.Language,
			"status":        row.Status,
			"overall_score": score,
		})
	}

	middleware.WriteJSON(w, http.StatusOK, map[string]any{
		"tenant_id":        DemoTenantID,
		"tenant_name":      DemoTenantName,
		"api_key":          DemoAPIKeySecret,
		"rate_limit_rpm":   DemoRateLimitRPM,
		"active_rubric_id": DemoRubricID,
		"seeded_calls":     seededCalls,
		"sample_dlq_job_id": DemoDLQJobID,
		"sample_webhook_delivery_ids": []uuid.UUID{
			DemoDeliverySuccessID,
			DemoDeliveryFailedID,
		},
	})
}

func buildDemoCallSpecs() []demoCallSeedSpec {
	return []demoCallSeedSpec{
		{
			ID:           DemoCallHinglishID,
			AudioFile:    "demo_hinglish_refund.wav",
			ExternalRef:  "DEMO-HINGLISH-001",
			AgentName:    "Aarav Sharma",
			Language:     "hi-en",
			DurationMs:   95000,
			TalkRatio:    0.44,
			OverallScore: 78.0,
			Sentiment:    "mixed",
			Summary:      "Customer escalated a delayed delivery and requested a refund; agent verified order ID and initiated priority refund.",
			Segments: []struct {
				ID      uuid.UUID
				SeqID   int32
				Speaker string
				StartMs int32
				EndMs   int32
				Text    string
			}{
				{uuid.MustParse("00000001-0001-4000-8000-000000000001"), 1, "agent", 500, 6200, "Namaste, ChatterBetter Support mein aapka swagat hai. Main Aarav bol raha hoon, kaise madad kar sakta hoon?"},
				{uuid.MustParse("00000001-0001-4000-8000-000000000002"), 2, "customer", 18400, 21900, "Bhaiya mera order abhi tak dispatch nahi hua, refund chahiye."},
				{uuid.MustParse("00000001-0001-4000-8000-000000000003"), 3, "agent", 24100, 29500, "Ji zaroor, kya aap apna order ID #CB-8841 confirm kar sakte hain taaki main status check kar sakoon?"},
				{uuid.MustParse("00000001-0001-4000-8000-000000000004"), 4, "agent", 78000, 84200, "Aapka priority refund process kar diya gaya hai, amount aapko soon mil jayega."},
			},
			Findings: map[string]any{
				"overall_score": 78,
				"sentiment": map[string]any{
					"overall":    "mixed",
					"trajectory": "negative_to_neutral",
					"arc_points": []map[string]any{
						{"time_ms": 15000, "score": -0.65},
						{"time_ms": 92000, "score": 0.20},
					},
				},
				"summary": "Customer escalated a delayed delivery and requested a refund; agent verified order ID and initiated priority refund.",
				"metrics": map[string]any{
					"agent_talk_ms":        58080,
					"customer_talk_ms":     73920,
					"talk_to_listen_ratio": 0.44,
					"interruption_count":   2,
					"longest_monologue_ms": 19500,
				},
				"criteria_results": []map[string]any{
					{
						"criterion_id":      "verify_identity",
						"label":             "Verified customer phone or order ID",
						"passed":            true,
						"score":             25,
						"max_score":         25,
						"evidence_start_ms": 24100,
						"evidence_end_ms":   29500,
						"rationale":         "Agent asked for and confirmed order #CB-8841.",
					},
					{
						"criterion_id":      "empathy_deescalation",
						"label":             "Acknowledged frustration empathetically",
						"passed":            true,
						"score":             28,
						"max_score":         30,
						"evidence_start_ms": 24100,
						"evidence_end_ms":   29500,
						"rationale":         "Agent remained calm and polite in Hinglish.",
					},
					{
						"criterion_id":      "sla_disclosure",
						"label":             "Stated refund timeline clearly",
						"passed":            false,
						"score":             0,
						"max_score":         20,
						"evidence_start_ms": 78000,
						"evidence_end_ms":   84200,
						"rationale":         "Agent promised 'soon' without stating the 3-5 business day policy.",
					},
					{
						"criterion_id":      "resolution_closure",
						"label":             "Confirmed next steps and ticket closure",
						"passed":            true,
						"score":             25,
						"max_score":         25,
						"evidence_start_ms": 78000,
						"evidence_end_ms":   84200,
						"rationale":         "Agent confirmed refund initiation.",
					},
				},
				"flags": []map[string]any{
					{"type": "objection", "label": "Refund Escalation", "severity": "high", "start_ms": 18400, "end_ms": 21900},
					{"type": "compliance_miss", "label": "Missing SLA Timeline", "severity": "medium", "start_ms": 78000, "end_ms": 84200},
				},
			},
		},
		{
			ID:           DemoCallBillingID,
			AudioFile:    "demo_saas_billing.wav",
			ExternalRef:  "DEMO-BILLING-002",
			AgentName:    "Meera Krishnan",
			Language:     "en",
			DurationMs:   56000,
			TalkRatio:    0.48,
			OverallScore: 92.0,
			Sentiment:    "positive",
			Summary:      "Customer asked about duplicate SaaS seat invoice; agent verified workspace ID, issued credit memo, and confirmed 3-5 business day reversal.",
			Segments: []struct {
				ID      uuid.UUID
				SeqID   int32
				Speaker string
				StartMs int32
				EndMs   int32
				Text    string
			}{
				{uuid.MustParse("00000002-0001-4000-8000-000000000001"), 1, "agent", 1000, 6000, "Thank you for calling billing support, my name is Meera. May I verify your account email or invoice ID?"},
				{uuid.MustParse("00000002-0001-4000-8000-000000000002"), 2, "customer", 7000, 14000, "Sure, it is INV-4029. We were billed twice for two seats."},
				{uuid.MustParse("00000002-0001-4000-8000-000000000003"), 3, "agent", 42000, 51000, "I have voided the duplicate charge; the credit will reflect on your card within 3 to 5 business days."},
			},
			Findings: map[string]any{
				"overall_score": 92,
				"sentiment": map[string]any{
					"overall":    "positive",
					"trajectory": "neutral_to_positive",
					"arc_points": []map[string]any{
						{"time_ms": 10000, "score": 0.05},
						{"time_ms": 51000, "score": 0.82},
					},
				},
				"summary": "Customer asked about duplicate SaaS seat invoice; agent verified workspace ID, issued credit memo, and confirmed 3-5 business day reversal.",
				"metrics": map[string]any{
					"agent_talk_ms":        48000,
					"customer_talk_ms":     52000,
					"talk_to_listen_ratio": 0.48,
					"interruption_count":   0,
					"longest_monologue_ms": 14000,
				},
				"criteria_results": []map[string]any{
					{"criterion_id": "verify_identity", "label": "Verified customer phone or order ID", "passed": true, "score": 25, "max_score": 25, "evidence_start_ms": 1000, "evidence_end_ms": 14000, "rationale": "Confirmed invoice INV-4029."},
					{"criterion_id": "empathy_deescalation", "label": "Acknowledged frustration empathetically", "passed": true, "score": 25, "max_score": 30, "evidence_start_ms": 42000, "evidence_end_ms": 51000, "rationale": "Clear and reassuring tone."},
					{"criterion_id": "sla_disclosure", "label": "Stated refund or resolution timeline clearly", "passed": true, "score": 20, "max_score": 20, "evidence_start_ms": 42000, "evidence_end_ms": 51000, "rationale": "Stated 3 to 5 business days explicitly."},
					{"criterion_id": "resolution_closure", "label": "Confirmed next steps and ticket closure", "passed": true, "score": 22, "max_score": 25, "evidence_start_ms": 42000, "evidence_end_ms": 51000, "rationale": "Confirmed credit memo completion."},
				},
				"flags": []map[string]any{
					{"type": "coaching_moment", "label": "Clear SLA Disclosure", "severity": "low", "start_ms": 42000, "end_ms": 51000},
				},
			},
		},
		{
			ID:           DemoCallFintechID,
			AudioFile:    "demo_fintech_kyc.wav",
			ExternalRef:  "DEMO-FINTECH-003",
			AgentName:    "Kabir Mehta",
			Language:     "en-IN",
			DurationMs:   76000,
			TalkRatio:    0.62,
			OverallScore: 61.0,
			Sentiment:    "negative",
			Summary:      "Fintech KYC verification call where agent skipped mandatory recording disclosure and spoke over customer.",
			Segments: []struct {
				ID      uuid.UUID
				SeqID   int32
				Speaker string
				StartMs int32
				EndMs   int32
				Text    string
			}{
				{uuid.MustParse("00000003-0001-4000-8000-000000000001"), 1, "agent", 1200, 8200, "Hello, calling for your KYC update. Tell me your registered mobile number right away."},
				{uuid.MustParse("00000003-0001-4000-8000-000000000002"), 2, "customer", 12000, 18500, "Wait, why did you not disclose if this call is recorded before asking my details?"},
				{uuid.MustParse("00000003-0001-4000-8000-000000000003"), 3, "agent", 64000, 72000, "We will update your account shortly, thank you."},
			},
			Findings: map[string]any{
				"overall_score": 61,
				"sentiment": map[string]any{
					"overall":    "negative",
					"trajectory": "negative_flat",
					"arc_points": []map[string]any{
						{"time_ms": 15000, "score": -0.72},
						{"time_ms": 72000, "score": -0.55},
					},
				},
				"summary": "Fintech KYC verification call where agent skipped mandatory recording disclosure and spoke over customer.",
				"metrics": map[string]any{
					"agent_talk_ms":        74400,
					"customer_talk_ms":     45600,
					"talk_to_listen_ratio": 0.62,
					"interruption_count":   4,
					"longest_monologue_ms": 28400,
				},
				"criteria_results": []map[string]any{
					{"criterion_id": "verify_identity", "label": "Verified customer phone or order ID", "passed": true, "score": 25, "max_score": 25, "evidence_start_ms": 1200, "evidence_end_ms": 8200, "rationale": "Requested registered mobile number."},
					{"criterion_id": "empathy_deescalation", "label": "Acknowledged frustration empathetically", "passed": false, "score": 16, "max_score": 30, "evidence_start_ms": 12000, "evidence_end_ms": 18500, "rationale": "Interrupted customer concern."},
					{"criterion_id": "sla_disclosure", "label": "Stated refund or resolution timeline clearly", "passed": false, "score": 0, "max_score": 20, "evidence_start_ms": 64000, "evidence_end_ms": 72000, "rationale": "Said 'shortly' without SLA."},
					{"criterion_id": "resolution_closure", "label": "Confirmed next steps and ticket closure", "passed": true, "score": 20, "max_score": 25, "evidence_start_ms": 64000, "evidence_end_ms": 72000, "rationale": "Closed call politely."},
				},
				"flags": []map[string]any{
					{"type": "compliance_miss", "label": "Skipped Recording Consent", "severity": "high", "start_ms": 1200, "end_ms": 8200},
					{"type": "objection", "label": "Customer Privacy Pushback", "severity": "high", "start_ms": 12000, "end_ms": 18500},
				},
			},
		},
	}
}
