package middleware

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/google/uuid"
)

const streamTokenPrefix = "st_"

// StreamTokenClaims holds short-lived authorization claims for WS /v1/calls/{id}/stream.
type StreamTokenClaims struct {
	CallID        uuid.UUID `json:"call_id"`
	TenantID      uuid.UUID `json:"tenant_id"`
	RubricID      uuid.UUID `json:"rubric_id"`
	RubricVersion int32     `json:"rubric_version"`
	Mode          string    `json:"mode"`
	ExpiresAt     int64     `json:"exp"`
}

// StreamTokenManager signs and verifies short-lived WebSocket stream tokens.
type StreamTokenManager struct {
	secret []byte
}

// NewStreamTokenManager initializes an HMAC-SHA256 StreamTokenManager.
func NewStreamTokenManager(secret string) *StreamTokenManager {
	return &StreamTokenManager{secret: []byte(secret)}
}

// Issue creates a signed stream token valid for ttl.
func (m *StreamTokenManager) Issue(claims StreamTokenClaims, ttl time.Duration) (string, time.Time, error) {
	if ttl <= 0 {
		ttl = 15 * time.Minute
	}
	exp := time.Now().UTC().Add(ttl)
	claims.ExpiresAt = exp.Unix()

	payloadBytes, err := json.Marshal(claims)
	if err != nil {
		return "", time.Time{}, fmt.Errorf("marshal stream token claims: %w", err)
	}

	payloadEnc := base64.RawURLEncoding.EncodeToString(payloadBytes)
	sigEnc := m.sign(payloadEnc)
	return streamTokenPrefix + payloadEnc + "." + sigEnc, exp, nil
}

// Verify validates signature and expiry on a stream token.
func (m *StreamTokenManager) Verify(token string) (StreamTokenClaims, error) {
	if !strings.HasPrefix(token, streamTokenPrefix) {
		return StreamTokenClaims{}, errors.New("invalid stream token prefix")
	}
	raw := strings.TrimPrefix(token, streamTokenPrefix)
	parts := strings.SplitN(raw, ".", 2)
	if len(parts) != 2 {
		return StreamTokenClaims{}, errors.New("malformed stream token")
	}

	expectedSig := m.sign(parts[0])
	if !hmac.Equal([]byte(parts[1]), []byte(expectedSig)) {
		return StreamTokenClaims{}, errors.New("invalid stream token signature")
	}

	payloadBytes, err := base64.RawURLEncoding.DecodeString(parts[0])
	if err != nil {
		return StreamTokenClaims{}, fmt.Errorf("decode stream token payload: %w", err)
	}

	var claims StreamTokenClaims
	if err := json.Unmarshal(payloadBytes, &claims); err != nil {
		return StreamTokenClaims{}, fmt.Errorf("unmarshal stream token claims: %w", err)
	}
	if time.Now().UTC().Unix() > claims.ExpiresAt {
		return StreamTokenClaims{}, errors.New("stream token expired")
	}
	return claims, nil
}

func (m *StreamTokenManager) sign(payloadEnc string) string {
	mac := hmac.New(sha256.New, m.secret)
	_, _ = mac.Write([]byte(payloadEnc))
	return base64.RawURLEncoding.EncodeToString(mac.Sum(nil))
}
