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
	"github.com/chatterbetter/chatterbetter/gateway/internal/repository/sqlcgen"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
)

type rubricCriterionDTO struct {
	CriterionID         string `json:"criterion_id"`
	Label               string `json:"label"`
	Description         string `json:"description"`
	Weight              int    `json:"weight"`
	MandatoryCompliance bool   `json:"mandatory_compliance"`
}

type rubricCalibrationStatsDTO struct {
	ScoredCalls                int64   `json:"scored_calls"`
	OverrideCount              int64   `json:"override_count"`
	AIvsHumanAgreementRatePct  float64 `json:"ai_vs_human_agreement_rate_pct"`
	AvgScoreDrift              float64 `json:"avg_score_drift"`
}

type rubricDTO struct {
	ID               uuid.UUID                 `json:"id"`
	TenantID         uuid.UUID                 `json:"tenant_id"`
	Name             string                    `json:"name"`
	Version          int32                     `json:"version"`
	IsActive         bool                      `json:"is_active"`
	Criteria         []rubricCriterionDTO      `json:"criteria"`
	CalibrationStats rubricCalibrationStatsDTO `json:"calibration_stats"`
	CreatedAt        time.Time                 `json:"created_at"`
}

type upsertRubricRequest struct {
	RubricID *string              `json:"rubric_id,omitempty"`
	Name     string               `json:"name"`
	IsActive *bool                `json:"is_active,omitempty"`
	Criteria []rubricCriterionDTO `json:"criteria"`
}

func (s *Server) handleListRubrics(w http.ResponseWriter, r *http.Request) {
	tc, _ := middleware.Tenant(r.Context())
	q := r.URL.Query()

	includeInactive := false
	if raw := strings.TrimSpace(q.Get("include_inactive")); raw != "" {
		b, err := strconv.ParseBool(raw)
		if err != nil {
			middleware.WriteError(w, r, http.StatusBadRequest, "VALIDATION_ERROR", "include_inactive must be boolean")
			return
		}
		includeInactive = b
	}

	var nameFilter *string
	if raw := strings.TrimSpace(q.Get("name")); raw != "" {
		nameFilter = &raw
	}

	rows, err := s.store.ListRubricsByTenant(r.Context(), sqlcgen.ListRubricsByTenantParams{
		TenantID:        tc.TenantID,
		IncludeInactive: includeInactive,
		Name:            nameFilter,
	})
	if err != nil {
		middleware.WriteError(w, r, http.StatusInternalServerError, "INTERNAL_ERROR", "failed to list rubrics")
		return
	}

	items := make([]rubricDTO, 0, len(rows))
	for _, row := range rows {
		items = append(items, s.buildRubricDTO(r, tc.TenantID, row))
	}

	middleware.WriteJSON(w, http.StatusOK, map[string]any{
		"items": items,
	})
}

func (s *Server) handleCreateRubric(w http.ResponseWriter, r *http.Request) {
	tc, _ := middleware.Tenant(r.Context())

	var req upsertRubricRequest
	if !decodeJSON(w, r, &req, false) {
		return
	}

	name := strings.TrimSpace(req.Name)
	if name == "" {
		middleware.WriteError(w, r, http.StatusBadRequest, "VALIDATION_ERROR", "rubric name is required")
		return
	}
	if errMsg := validateCriteria(req.Criteria); errMsg != "" {
		middleware.WriteError(w, r, http.StatusBadRequest, "VALIDATION_ERROR", errMsg)
		return
	}

	criteriaJSON, err := json.Marshal(req.Criteria)
	if err != nil {
		middleware.WriteError(w, r, http.StatusInternalServerError, "INTERNAL_ERROR", "failed to encode criteria")
		return
	}

	isActive := true
	if req.IsActive != nil {
		isActive = *req.IsActive
	}

	created, err := s.store.CreateRubric(r.Context(), sqlcgen.CreateRubricParams{
		TenantID:     tc.TenantID,
		Name:         name,
		Version:      1,
		CriteriaJson: criteriaJSON,
		IsActive:     isActive,
	})
	if err != nil {
		var pgErr *pgconn.PgError
		if errors.As(err, &pgErr) && pgErr.Code == "23505" {
			middleware.WriteError(w, r, http.StatusConflict, "CONFLICT", "rubric name already exists; use PUT /v1/rubrics/{id} to publish a new version")
			return
		}
		middleware.WriteError(w, r, http.StatusInternalServerError, "INTERNAL_ERROR", "failed to create rubric")
		return
	}

	middleware.WriteJSON(w, http.StatusCreated, s.buildRubricDTO(r, tc.TenantID, created))
}

func (s *Server) handleUpdateRubric(w http.ResponseWriter, r *http.Request) {
	tc, _ := middleware.Tenant(r.Context())

	var req upsertRubricRequest
	if !decodeJSON(w, r, &req, false) {
		return
	}

	rawID := strings.TrimSpace(r.PathValue("id"))
	if rawID == "" && req.RubricID != nil {
		rawID = strings.TrimSpace(*req.RubricID)
	}
	rubricID, err := uuid.Parse(rawID)
	if err != nil {
		middleware.WriteError(w, r, http.StatusBadRequest, "VALIDATION_ERROR", "valid rubric id is required")
		return
	}

	existing, err := s.store.GetRubricByID(r.Context(), sqlcgen.GetRubricByIDParams{
		ID:       rubricID,
		TenantID: tc.TenantID,
	})
	if err != nil {
		if errors.Is(err, pgx.ErrNoRows) {
			middleware.WriteError(w, r, http.StatusNotFound, "NOT_FOUND", "rubric not found")
			return
		}
		middleware.WriteError(w, r, http.StatusInternalServerError, "INTERNAL_ERROR", "failed to load rubric")
		return
	}

	if errMsg := validateCriteria(req.Criteria); errMsg != "" {
		middleware.WriteError(w, r, http.StatusBadRequest, "VALIDATION_ERROR", errMsg)
		return
	}

	name := strings.TrimSpace(req.Name)
	if name == "" {
		name = existing.Name
	}
	isActive := true
	if req.IsActive != nil {
		isActive = *req.IsActive
	}

	criteriaJSON, err := json.Marshal(req.Criteria)
	if err != nil {
		middleware.WriteError(w, r, http.StatusInternalServerError, "INTERNAL_ERROR", "failed to encode criteria")
		return
	}

	updated, err := s.store.PublishNewRubricVersion(r.Context(), tc.TenantID, name, criteriaJSON, isActive)
	if err != nil {
		middleware.WriteError(w, r, http.StatusInternalServerError, "INTERNAL_ERROR", "failed to publish rubric version")
		return
	}

	middleware.WriteJSON(w, http.StatusOK, s.buildRubricDTO(r, tc.TenantID, updated))
}

func (s *Server) buildRubricDTO(r *http.Request, tenantID uuid.UUID, row sqlcgen.QaRubric) rubricDTO {
	var criteria []rubricCriterionDTO
	if err := json.Unmarshal(row.CriteriaJson, &criteria); err != nil {
		criteria = []rubricCriterionDTO{}
	}

	stats := rubricCalibrationStatsDTO{
		AIvsHumanAgreementRatePct: 100.0,
	}
	if dbStats, err := s.store.GetRubricCalibrationStats(r.Context(), sqlcgen.GetRubricCalibrationStatsParams{
		TenantID: tenantID,
		RubricID: row.ID,
	}); err == nil {
		stats.ScoredCalls = dbStats.ScoredCalls
		stats.OverrideCount = dbStats.OverrideCount
		stats.AvgScoreDrift = math.Round(dbStats.AvgScoreDrift*100) / 100
		if dbStats.ScoredCalls > 0 && len(criteria) > 0 {
			totalCriteriaEvaluated := float64(dbStats.ScoredCalls) * float64(len(criteria))
			agreed := totalCriteriaEvaluated - float64(dbStats.OverrideCount)
			if agreed < 0 {
				agreed = 0
			}
			stats.AIvsHumanAgreementRatePct = math.Round((agreed/totalCriteriaEvaluated)*1000) / 10
		}
	}

	return rubricDTO{
		ID:               row.ID,
		TenantID:         row.TenantID,
		Name:             row.Name,
		Version:          row.Version,
		IsActive:         row.IsActive,
		Criteria:         criteria,
		CalibrationStats: stats,
		CreatedAt:        row.CreatedAt,
	}
}

func validateCriteria(criteria []rubricCriterionDTO) string {
	if len(criteria) == 0 {
		return "criteria must contain at least one item"
	}
	seen := make(map[string]struct{}, len(criteria))
	sum := 0
	for _, c := range criteria {
		id := strings.TrimSpace(c.CriterionID)
		if id == "" {
			return "each criterion must include a non-empty criterion_id"
		}
		if _, dup := seen[id]; dup {
			return fmt.Sprintf("duplicate criterion_id %q", id)
		}
		seen[id] = struct{}{}
		if strings.TrimSpace(c.Label) == "" {
			return fmt.Sprintf("criterion %q must include a label", id)
		}
		if c.Weight <= 0 {
			return fmt.Sprintf("criterion %q weight must be > 0", id)
		}
		sum += c.Weight
	}
	if sum != 100 {
		return fmt.Sprintf("criteria weights must sum to exactly 100 (got %d)", sum)
	}
	return ""
}
