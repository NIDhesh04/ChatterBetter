package handlers

import (
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/chatterbetter/chatterbetter/gateway/internal/middleware"
	"github.com/chatterbetter/chatterbetter/gateway/internal/repository"
	"github.com/chatterbetter/chatterbetter/gateway/internal/repository/sqlcgen"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
)

type createCallRequest struct {
	ExternalRef *string `json:"external_ref"`
	AgentName   string  `json:"agent_name"`
	Language    string  `json:"language"`
	Mode        string  `json:"mode"`
	RubricID    *string `json:"rubric_id"`
}

type flagCounts struct {
	ComplianceMiss int `json:"compliance_miss"`
	Objection      int `json:"objection"`
	CoachingMoment int `json:"coaching_moment"`
}

type callSummaryDTO struct {
	ID          uuid.UUID  `json:"id"`
	TenantID    uuid.UUID  `json:"tenant_id"`
	ExternalRef *string    `json:"external_ref"`
	AgentName   string     `json:"agent_name"`
	Language    string     `json:"language"`
	Status      string     `json:"status"`
	DurationMs  *int32     `json:"duration_ms"`
	TalkRatio   *float64   `json:"talk_ratio"`
	OverallScore *float64  `json:"overall_score"`
	Sentiment   *string    `json:"sentiment"`
	FlagCounts  flagCounts `json:"flag_counts"`
	CreatedAt   time.Time  `json:"created_at"`
	CompletedAt *time.Time `json:"completed_at"`
}

type scorecardFindingsShape struct {
	CriteriaResults []struct {
		CriterionID string  `json:"criterion_id"`
		Score       float64 `json:"score"`
		MaxScore    float64 `json:"max_score"`
	} `json:"criteria_results"`
	Flags []struct {
		Type string `json:"type"`
	} `json:"flags"`
}

type segmentDTO struct {
	ID         uuid.UUID `json:"id"`
	CallID     uuid.UUID `json:"call_id"`
	SeqID      int32     `json:"seq_id"`
	Speaker    string    `json:"speaker"`
	StartMs    int32     `json:"start_ms"`
	EndMs      int32     `json:"end_ms"`
	Text       string    `json:"text"`
	Confidence *float64  `json:"confidence"`
}

type scorecardDTO struct {
	ID             uuid.UUID       `json:"id"`
	CallID         uuid.UUID       `json:"call_id"`
	RubricID       uuid.UUID       `json:"rubric_id"`
	IdempotencyKey string          `json:"idempotency_key"`
	OverallScore   float64         `json:"overall_score"`
	Sentiment      string          `json:"sentiment"`
	Summary        string          `json:"summary"`
	FindingsJSON   json.RawMessage `json:"findings_json"`
	ModelName      string          `json:"model_name"`
	ProcessingMs   int32           `json:"processing_ms"`
	CreatedAt      time.Time       `json:"created_at"`
}

type overrideDTO struct {
	ID           uuid.UUID `json:"id"`
	ScorecardID  uuid.UUID `json:"scorecard_id"`
	ReviewerName string    `json:"reviewer_name"`
	CriterionID  string    `json:"criterion_id"`
	AiScore      float64   `json:"ai_score"`
	HumanScore   float64   `json:"human_score"`
	Note         string    `json:"note"`
	CreatedAt    time.Time `json:"created_at"`
}

func (s *Server) handleCreateCall(w http.ResponseWriter, r *http.Request) {
	tc, _ := middleware.Tenant(r.Context())

	var req createCallRequest
	if !decodeJSON(w, r, &req, true) {
		return
	}

	if strings.TrimSpace(req.AgentName) == "" {
		req.AgentName = "Unknown Agent"
	}
	if req.Language == "" {
		req.Language = "en-IN"
	}
	switch req.Language {
	case "en", "en-IN", "hi-en", "hi":
	default:
		middleware.WriteError(w, r, http.StatusBadRequest, "VALIDATION_ERROR", "language must be one of en, en-IN, hi-en, hi")
		return
	}

	if req.Mode == "" {
		req.Mode = "audio_pcm"
	}
	switch req.Mode {
	case "audio_pcm", "transcript_chunks":
	default:
		middleware.WriteError(w, r, http.StatusBadRequest, "VALIDATION_ERROR", "mode must be audio_pcm or transcript_chunks")
		return
	}

	var rubric sqlcgen.QaRubric
	var err error
	if req.RubricID != nil && strings.TrimSpace(*req.RubricID) != "" {
		rubricID, parseErr := uuid.Parse(strings.TrimSpace(*req.RubricID))
		if parseErr != nil {
			middleware.WriteError(w, r, http.StatusBadRequest, "VALIDATION_ERROR", "invalid rubric_id")
			return
		}
		rubric, err = s.store.GetRubricByID(r.Context(), sqlcgen.GetRubricByIDParams{
			ID:       rubricID,
			TenantID: tc.TenantID,
		})
	} else {
		rubric, err = s.store.GetActiveRubricByTenant(r.Context(), tc.TenantID)
	}
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			middleware.WriteError(w, r, http.StatusNotFound, "NOT_FOUND", "active rubric not found for tenant")
			return
		}
		middleware.WriteError(w, r, http.StatusInternalServerError, "INTERNAL_ERROR", "failed to resolve rubric")
		return
	}

	call, err := s.store.CreateCall(r.Context(), sqlcgen.CreateCallParams{
		TenantID:    tc.TenantID,
		AgentName:   strings.TrimSpace(req.AgentName),
		Language:    req.Language,
		ExternalRef: req.ExternalRef,
	})
	if err != nil {
		middleware.WriteError(w, r, http.StatusInternalServerError, "INTERNAL_ERROR", "failed to create call")
		return
	}

	token, exp, err := s.tokens.Issue(middleware.StreamTokenClaims{
		CallID:        call.ID,
		TenantID:      tc.TenantID,
		RubricID:      rubric.ID,
		RubricVersion: rubric.Version,
		Mode:          req.Mode,
	}, 15*time.Minute)
	if err != nil {
		middleware.WriteError(w, r, http.StatusInternalServerError, "INTERNAL_ERROR", "failed to issue stream token")
		return
	}

	wsBase := strings.Replace(s.cfg.PublicURL, "https://", "wss://", 1)
	wsBase = strings.Replace(wsBase, "http://", "ws://", 1)
	wsURL := fmt.Sprintf("%s/v1/calls/%s/stream?token=%s", wsBase, call.ID.String(), token)

	middleware.WriteJSON(w, http.StatusCreated, map[string]any{
		"call_id":                 call.ID,
		"tenant_id":               call.TenantID,
		"status":                  call.Status,
		"language":                call.Language,
		"mode":                    req.Mode,
		"rubric_id":               rubric.ID,
		"ws_url":                  wsURL,
		"stream_token":            token,
		"stream_token_expires_at": exp,
		"created_at":              call.CreatedAt,
	})
}

func (s *Server) handleListCalls(w http.ResponseWriter, r *http.Request) {
	tc, _ := middleware.Tenant(r.Context())
	q := r.URL.Query()

	limit := int32(20)
	if raw := strings.TrimSpace(q.Get("limit")); raw != "" {
		v, err := strconv.Atoi(raw)
		if err != nil || v < 1 || v > 100 {
			middleware.WriteError(w, r, http.StatusBadRequest, "VALIDATION_ERROR", "limit must be an integer between 1 and 100")
			return
		}
		limit = int32(v)
	}

	params := sqlcgen.ListCallsKeysetParams{
		TenantID:  tc.TenantID,
		PageLimit: limit + 1,
	}

	if raw := strings.TrimSpace(q.Get("cursor")); raw != "" {
		ts, id, err := repository.DecodeCursor(raw)
		if err != nil {
			middleware.WriteError(w, r, http.StatusBadRequest, "VALIDATION_ERROR", "invalid cursor")
			return
		}
		params.CursorCreatedAt = &ts
		params.CursorID = &id
	}
	if v := strings.TrimSpace(q.Get("status")); v != "" {
		switch v {
		case "ingesting", "queued", "processing", "completed", "failed":
			params.Status = &v
		default:
			middleware.WriteError(w, r, http.StatusBadRequest, "VALIDATION_ERROR", "invalid status filter")
			return
		}
	}
	if v := strings.TrimSpace(q.Get("sentiment")); v != "" {
		switch v {
		case "positive", "neutral", "mixed", "negative":
			params.Sentiment = &v
		default:
			middleware.WriteError(w, r, http.StatusBadRequest, "VALIDATION_ERROR", "invalid sentiment filter")
			return
		}
	}
	if v := strings.TrimSpace(q.Get("min_score")); v != "" {
		f, err := strconv.ParseFloat(v, 64)
		if err != nil || f < 0 || f > 100 {
			middleware.WriteError(w, r, http.StatusBadRequest, "VALIDATION_ERROR", "min_score must be between 0 and 100")
			return
		}
		params.MinScore = &f
	}
	if v := strings.TrimSpace(q.Get("max_score")); v != "" {
		f, err := strconv.ParseFloat(v, 64)
		if err != nil || f < 0 || f > 100 {
			middleware.WriteError(w, r, http.StatusBadRequest, "VALIDATION_ERROR", "max_score must be between 0 and 100")
			return
		}
		params.MaxScore = &f
	}
	if v := strings.TrimSpace(q.Get("flag_type")); v != "" {
		switch v {
		case "compliance_miss", "objection", "coaching_moment":
			params.FlagType = &v
		default:
			middleware.WriteError(w, r, http.StatusBadRequest, "VALIDATION_ERROR", "invalid flag_type filter")
			return
		}
	}
	if v := strings.TrimSpace(q.Get("from")); v != "" {
		ts, err := time.Parse(time.RFC3339Nano, v)
		if err != nil {
			middleware.WriteError(w, r, http.StatusBadRequest, "VALIDATION_ERROR", "invalid from timestamp")
			return
		}
		params.CreatedFrom = &ts
	}
	if v := strings.TrimSpace(q.Get("to")); v != "" {
		ts, err := time.Parse(time.RFC3339Nano, v)
		if err != nil {
			middleware.WriteError(w, r, http.StatusBadRequest, "VALIDATION_ERROR", "invalid to timestamp")
			return
		}
		params.CreatedTo = &ts
	}
	if v := strings.TrimSpace(q.Get("q")); v != "" {
		params.SearchQuery = &v
	}

	rows, err := s.store.ListCallsKeyset(r.Context(), params)
	if err != nil {
		middleware.WriteError(w, r, http.StatusInternalServerError, "INTERNAL_ERROR", "failed to list calls")
		return
	}

	hasMore := false
	if len(rows) > int(limit) {
		hasMore = true
		rows = rows[:limit]
	}

	items := make([]callSummaryDTO, 0, len(rows))
	for _, row := range rows {
		items = append(items, callSummaryDTO{
			ID:           row.ID,
			TenantID:     row.TenantID,
			ExternalRef:  row.ExternalRef,
			AgentName:    row.AgentName,
			Language:     row.Language,
			Status:       row.Status,
			DurationMs:   row.DurationMs,
			TalkRatio:    row.TalkRatio,
			OverallScore: row.OverallScore,
			Sentiment:    row.ScorecardSentiment,
			FlagCounts:   countFlags(row.ScorecardFindingsJson),
			CreatedAt:    row.CreatedAt,
			CompletedAt:  row.CompletedAt,
		})
	}

	var nextCursor *string
	if hasMore && len(rows) > 0 {
		last := rows[len(rows)-1]
		c := repository.EncodeCursor(last.CreatedAt, last.ID)
		nextCursor = &c
	}

	middleware.WriteJSON(w, http.StatusOK, map[string]any{
		"items":       items,
		"next_cursor": nextCursor,
		"has_more":    hasMore,
	})
}

func (s *Server) handleGetCall(w http.ResponseWriter, r *http.Request) {
	tc, _ := middleware.Tenant(r.Context())

	callID, err := uuid.Parse(r.PathValue("id"))
	if err != nil {
		middleware.WriteError(w, r, http.StatusBadRequest, "VALIDATION_ERROR", "invalid call id")
		return
	}

	call, err := s.store.GetCallByID(r.Context(), sqlcgen.GetCallByIDParams{
		ID:       callID,
		TenantID: tc.TenantID,
	})
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			middleware.WriteError(w, r, http.StatusNotFound, "NOT_FOUND", "call not found")
			return
		}
		middleware.WriteError(w, r, http.StatusInternalServerError, "INTERNAL_ERROR", "failed to fetch call")
		return
	}

	var audioURL *string
	var audioExpiresAt *time.Time
	if call.AudioObjectKey != nil && *call.AudioObjectKey != "" && s.storage != nil {
		u, exp, presignErr := s.storage.PresignGetAudio(r.Context(), *call.AudioObjectKey, 15*time.Minute)
		if presignErr == nil {
			audioURL = &u
			audioExpiresAt = &exp
		}
	}

	segRows, err := s.store.ListTranscriptSegmentsByCall(r.Context(), sqlcgen.ListTranscriptSegmentsByCallParams{
		CallID:   call.ID,
		TenantID: tc.TenantID,
	})
	if err != nil {
		middleware.WriteError(w, r, http.StatusInternalServerError, "INTERNAL_ERROR", "failed to fetch transcript segments")
		return
	}

	segments := make([]segmentDTO, 0, len(segRows))
	for _, seg := range segRows {
		segments = append(segments, segmentDTO{
			ID:         seg.ID,
			CallID:     seg.CallID,
			SeqID:      seg.SeqID,
			Speaker:    seg.Speaker,
			StartMs:    seg.StartMs,
			EndMs:      seg.EndMs,
			Text:       seg.Text,
			Confidence: seg.Confidence,
		})
	}

	var scorecardOut *scorecardDTO
	overridesOut := make([]overrideDTO, 0)
	var calibratedScore *float64

	sc, err := s.store.GetScorecardByCallID(r.Context(), sqlcgen.GetScorecardByCallIDParams{
		CallID:   call.ID,
		TenantID: tc.TenantID,
	})
	if err == nil {
		scorecardOut = &scorecardDTO{
			ID:             sc.ID,
			CallID:         sc.CallID,
			RubricID:       sc.RubricID,
			IdempotencyKey: sc.IdempotencyKey,
			OverallScore:   sc.OverallScore,
			Sentiment:      sc.Sentiment,
			Summary:        sc.Summary,
			FindingsJSON:   json.RawMessage(sc.FindingsJson),
			ModelName:      sc.ModelName,
			ProcessingMs:   sc.ProcessingMs,
			CreatedAt:      sc.CreatedAt,
		}

		ovRows, ovErr := s.store.ListOverridesByScorecard(r.Context(), sqlcgen.ListOverridesByScorecardParams{
			ScorecardID: sc.ID,
			TenantID:    tc.TenantID,
		})
		if ovErr == nil {
			for _, ov := range ovRows {
				overridesOut = append(overridesOut, overrideDTO{
					ID:           ov.ID,
					ScorecardID:  ov.ScorecardID,
					ReviewerName: ov.ReviewerName,
					CriterionID:  ov.CriterionID,
					AiScore:      ov.AiScore,
					HumanScore:   ov.HumanScore,
					Note:         ov.Note,
					CreatedAt:    ov.CreatedAt,
				})
			}
		}

		cal, _, _ := computeCalibratedScore(sc.OverallScore, sc.FindingsJson, ovRows)
		calibratedScore = &cal
	} else if !errors.Is(err, pgx.ErrNoRows) {
		middleware.WriteError(w, r, http.StatusInternalServerError, "INTERNAL_ERROR", "failed to fetch scorecard")
		return
	}

	middleware.WriteJSON(w, http.StatusOK, map[string]any{
		"call":                 call,
		"audio_url":            audioURL,
		"audio_url_expires_at": audioExpiresAt,
		"segments":             segments,
		"scorecard":            scorecardOut,
		"overrides":            overridesOut,
		"calibrated_score":     calibratedScore,
	})
}

type createOverrideRequest struct {
	ReviewerName string  `json:"reviewer_name"`
	CriterionID  string  `json:"criterion_id"`
	HumanScore   float64 `json:"human_score"`
	Note         string  `json:"note"`
}

func (s *Server) handleCreateOverride(w http.ResponseWriter, r *http.Request) {
	tc, _ := middleware.Tenant(r.Context())

	callID, err := uuid.Parse(r.PathValue("id"))
	if err != nil {
		middleware.WriteError(w, r, http.StatusBadRequest, "VALIDATION_ERROR", "invalid call id")
		return
	}

	var req createOverrideRequest
	if !decodeJSON(w, r, &req, false) {
		return
	}
	if strings.TrimSpace(req.ReviewerName) == "" || strings.TrimSpace(req.CriterionID) == "" {
		middleware.WriteError(w, r, http.StatusBadRequest, "VALIDATION_ERROR", "reviewer_name and criterion_id are required")
		return
	}
	if req.HumanScore < 0 {
		middleware.WriteError(w, r, http.StatusBadRequest, "VALIDATION_ERROR", "human_score must be >= 0")
		return
	}

	if _, err := s.store.GetCallByID(r.Context(), sqlcgen.GetCallByIDParams{
		ID:       callID,
		TenantID: tc.TenantID,
	}); err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			middleware.WriteError(w, r, http.StatusNotFound, "NOT_FOUND", "call not found")
			return
		}
		middleware.WriteError(w, r, http.StatusInternalServerError, "INTERNAL_ERROR", "failed to verify call")
		return
	}

	sc, err := s.store.GetScorecardByCallID(r.Context(), sqlcgen.GetScorecardByCallIDParams{
		CallID:   callID,
		TenantID: tc.TenantID,
	})
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			middleware.WriteError(w, r, http.StatusConflict, "CONFLICT", "call does not have a completed scorecard yet")
			return
		}
		middleware.WriteError(w, r, http.StatusInternalServerError, "INTERNAL_ERROR", "failed to load scorecard")
		return
	}

	var findings scorecardFindingsShape
	if err := json.Unmarshal(sc.FindingsJson, &findings); err != nil {
		middleware.WriteError(w, r, http.StatusInternalServerError, "INTERNAL_ERROR", "corrupt scorecard findings")
		return
	}

	var aiScore float64
	var maxScore float64
	foundCriterion := false
	for _, c := range findings.CriteriaResults {
		if c.CriterionID == req.CriterionID {
			aiScore = c.Score
			maxScore = c.MaxScore
			foundCriterion = true
			break
		}
	}
	if !foundCriterion {
		middleware.WriteError(w, r, http.StatusBadRequest, "VALIDATION_ERROR", "criterion_id not found in call scorecard")
		return
	}
	if req.HumanScore > maxScore {
		middleware.WriteError(w, r, http.StatusBadRequest, "VALIDATION_ERROR", fmt.Sprintf("human_score must be <= %.2f", maxScore))
		return
	}

	var created sqlcgen.QaOverride
	var allOverrides []sqlcgen.QaOverride
	var calibrated float64
	var agreementPct float64

	txErr := s.store.WithTx(r.Context(), func(q *sqlcgen.Queries) error {
		ov, err := q.CreateOverride(r.Context(), sqlcgen.CreateOverrideParams{
			ScorecardID:  sc.ID,
			TenantID:     tc.TenantID,
			ReviewerName: strings.TrimSpace(req.ReviewerName),
			CriterionID:  strings.TrimSpace(req.CriterionID),
			AiScore:      aiScore,
			HumanScore:   req.HumanScore,
			Note:         strings.TrimSpace(req.Note),
		})
		if err != nil {
			return err
		}
		created = ov

		allOverrides, err = q.ListOverridesByScorecard(r.Context(), sqlcgen.ListOverridesByScorecardParams{
			ScorecardID: sc.ID,
			TenantID:    tc.TenantID,
		})
		if err != nil {
			return err
		}

		calibrated, agreementPct, _ = computeCalibratedScore(sc.OverallScore, sc.FindingsJson, allOverrides)
		_, err = q.UpdateCallOverallScore(r.Context(), sqlcgen.UpdateCallOverallScoreParams{
			ID:           callID,
			TenantID:     tc.TenantID,
			OverallScore: &calibrated,
		})
		return err
	})
	if txErr != nil {
		middleware.WriteError(w, r, http.StatusInternalServerError, "INTERNAL_ERROR", "failed to save human override")
		return
	}

	middleware.WriteJSON(w, http.StatusCreated, map[string]any{
		"override": overrideDTO{
			ID:           created.ID,
			ScorecardID:  created.ScorecardID,
			ReviewerName: created.ReviewerName,
			CriterionID:  created.CriterionID,
			AiScore:      created.AiScore,
			HumanScore:   created.HumanScore,
			Note:         created.Note,
			CreatedAt:    created.CreatedAt,
		},
		"ai_overall_score":   sc.OverallScore,
		"calibrated_score":   calibrated,
		"calibration_delta":  math.Round((calibrated-sc.OverallScore)*100) / 100,
		"agreement_rate_pct": agreementPct,
	})
}

func computeCalibratedScore(aiOverall float64, findingsBytes []byte, overrides []sqlcgen.QaOverride) (float64, float64, bool) {
	var findings scorecardFindingsShape
	if err := json.Unmarshal(findingsBytes, &findings); err != nil || len(findings.CriteriaResults) == 0 {
		return aiOverall, 100.0, false
	}

	latestByCriterion := make(map[string]sqlcgen.QaOverride)
	for _, ov := range overrides {
		latestByCriterion[ov.CriterionID] = ov
	}

	var total float64
	overriddenCount := 0
	for _, c := range findings.CriteriaResults {
		if ov, ok := latestByCriterion[c.CriterionID]; ok {
			total += ov.HumanScore
			if ov.HumanScore != ov.AiScore {
				overriddenCount++
			}
		} else {
			total += c.Score
		}
	}

	if total < 0 {
		total = 0
	}
	if total > 100 {
		total = 100
	}
	total = math.Round(total*100) / 100

	n := len(findings.CriteriaResults)
	agreement := math.Round((float64(n-overriddenCount)/float64(n))*1000) / 10
	return total, agreement, len(overrides) > 0
}

func countFlags(findingsBytes []byte) flagCounts {
	var fc flagCounts
	if len(findingsBytes) == 0 {
		return fc
	}
	var findings scorecardFindingsShape
	if err := json.Unmarshal(findingsBytes, &findings); err != nil {
		return fc
	}
	for _, fl := range findings.Flags {
		switch fl.Type {
		case "compliance_miss":
			fc.ComplianceMiss++
		case "objection":
			fc.Objection++
		case "coaching_moment":
			fc.CoachingMoment++
		}
	}
	return fc
}
