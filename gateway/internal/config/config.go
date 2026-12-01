package config

import (
	"fmt"
	"os"
	"strconv"
	"strings"
	"time"
)

// Config holds runtime configuration for the Go ingestion gateway.
type Config struct {
	Port               string
	PublicURL          string
	DatabaseURL        string
	RedisURL           string
	S3Endpoint         string
	S3PublicEndpoint   string
	S3Bucket           string
	S3Region           string
	S3AccessKey        string
	S3SecretKey        string
	S3UseSSL           bool
	StreamTokenSecret  string
	SeedDemoData       bool
	OutboxPollInterval time.Duration
	CORSAllowedOrigin  string
}

// Load parses gateway configuration from environment variables with local dev defaults.
func Load() (Config, error) {
	pollMs := getEnvInt("OUTBOX_POLL_INTERVAL_MS", 250)
	if pollMs <= 0 {
		return Config{}, fmt.Errorf("OUTBOX_POLL_INTERVAL_MS must be positive, got %d", pollMs)
	}

	port := getEnv("GATEWAY_PORT", getEnv("PORT", "8080"))
	publicURL := strings.TrimRight(getEnv("GATEWAY_PUBLIC_URL", "http://localhost:"+port), "/")

	s3Endpoint := getEnv("S3_ENDPOINT", "http://localhost:9000")
	s3Public := getEnv("S3_PUBLIC_ENDPOINT", s3Endpoint)

	accessKey := getEnv("S3_ACCESS_KEY", getEnv("MINIO_ROOT_USER", "chatterbetter_minio"))
	secretKey := getEnv("S3_SECRET_KEY", getEnv("MINIO_ROOT_PASSWORD", "chatterbetter_minio_pw"))

	cfg := Config{
		Port:               port,
		PublicURL:          publicURL,
		DatabaseURL:        getEnv("DATABASE_URL", "postgres://chatterbetter:chatterbetter_dev_pw@localhost:5432/chatterbetter?sslmode=disable"),
		RedisURL:           getEnv("REDIS_URL", "redis://localhost:6379/0"),
		S3Endpoint:         s3Endpoint,
		S3PublicEndpoint:   s3Public,
		S3Bucket:           getEnv("S3_BUCKET", "chatterbetter-audio"),
		S3Region:           getEnv("S3_REGION", "us-east-1"),
		S3AccessKey:        accessKey,
		S3SecretKey:        secretKey,
		S3UseSSL:           getEnvBool("S3_USE_SSL", strings.HasPrefix(strings.ToLower(s3Endpoint), "https://")),
		StreamTokenSecret:  getEnv("STREAM_TOKEN_SECRET", "dev-stream-token-secret-change-in-prod"),
		SeedDemoData:       getEnvBool("SEED_DEMO_DATA", false),
		OutboxPollInterval: time.Duration(pollMs) * time.Millisecond,
		CORSAllowedOrigin:  getEnv("CORS_ALLOWED_ORIGIN", "*"),
	}

	if cfg.DatabaseURL == "" {
		return Config{}, fmt.Errorf("DATABASE_URL is required")
	}
	if cfg.RedisURL == "" {
		return Config{}, fmt.Errorf("REDIS_URL is required")
	}
	if cfg.StreamTokenSecret == "" {
		return Config{}, fmt.Errorf("STREAM_TOKEN_SECRET is required")
	}
	return cfg, nil
}

func getEnv(key, fallback string) string {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		return v
	}
	return fallback
}

func getEnvBool(key string, fallback bool) bool {
	v := strings.TrimSpace(os.Getenv(key))
	if v == "" {
		return fallback
	}
	b, err := strconv.ParseBool(v)
	if err != nil {
		return fallback
	}
	return b
}

func getEnvInt(key string, fallback int) int {
	v := strings.TrimSpace(os.Getenv(key))
	if v == "" {
		return fallback
	}
	i, err := strconv.Atoi(v)
	if err != nil {
		return fallback
	}
	return i
}
