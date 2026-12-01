package main

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/chatterbetter/chatterbetter/gateway/internal/config"
	"github.com/chatterbetter/chatterbetter/gateway/internal/handlers"
	"github.com/chatterbetter/chatterbetter/gateway/internal/metrics"
	"github.com/chatterbetter/chatterbetter/gateway/internal/middleware"
	"github.com/chatterbetter/chatterbetter/gateway/internal/outbox"
	"github.com/chatterbetter/chatterbetter/gateway/internal/repository"
	"github.com/chatterbetter/chatterbetter/gateway/internal/storage"
	"github.com/chatterbetter/chatterbetter/gateway/internal/ws"
	"github.com/redis/go-redis/v9"
)

func main() {
	logger := slog.New(slog.NewJSONHandler(os.Stdout, &slog.HandlerOptions{Level: slog.LevelInfo}))
	slog.SetDefault(logger)

	cfg, err := config.Load()
	if err != nil {
		logger.Error("config_load_failed", slog.String("error", err.Error()))
		os.Exit(1)
	}

	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()

	pool, err := repository.NewPool(ctx, cfg.DatabaseURL)
	if err != nil {
		logger.Error("postgres_connect_failed", slog.String("error", err.Error()))
		os.Exit(1)
	}
	defer pool.Close()

	store := repository.NewStore(pool)

	redisOpts, err := redis.ParseURL(cfg.RedisURL)
	if err != nil {
		logger.Error("redis_url_invalid", slog.String("error", err.Error()))
		os.Exit(1)
	}
	rdb := redis.NewClient(redisOpts)
	defer func() { _ = rdb.Close() }()

	if err := rdb.Ping(ctx).Err(); err != nil {
		logger.Error("redis_ping_failed", slog.String("error", err.Error()))
		os.Exit(1)
	}

	objStorage, err := storage.NewMinIOStorage(
		cfg.S3Endpoint,
		cfg.S3PublicEndpoint,
		cfg.S3AccessKey,
		cfg.S3SecretKey,
		cfg.S3Bucket,
		cfg.S3Region,
	)
	if err != nil {
		logger.Error("minio_init_failed", slog.String("error", err.Error()))
		os.Exit(1)
	}
	if err := objStorage.EnsureBucket(ctx); err != nil {
		logger.Warn("minio_ensure_bucket_warning", slog.String("error", err.Error()))
	}

	if cfg.SeedDemoData {
		if err := handlers.SeedDemoData(ctx, store, objStorage, logger); err != nil {
			logger.Error("demo_seed_failed", slog.String("error", err.Error()))
			os.Exit(1)
		}
	}

	m := metrics.NewMetrics()
	limiter := middleware.NewRateLimiter(rdb)
	tokens := middleware.NewStreamTokenManager(cfg.StreamTokenSecret)
	wsHub := ws.NewHub(store, rdb, objStorage, tokens, limiter, m, logger)

	relayCtx, cancelRelay := context.WithCancel(context.Background())
	defer cancelRelay()
	relay := outbox.NewRelay(store, rdb, logger, m, cfg.OutboxPollInterval)
	go relay.Run(relayCtx)

	srv := handlers.NewServer(cfg, store, rdb, objStorage, tokens, limiter, m, wsHub, logger)
	httpServer := &http.Server{
		Addr:              ":" + cfg.Port,
		Handler:           srv.Handler(),
		ReadHeaderTimeout: 10 * time.Second,
	}

	errCh := make(chan error, 1)
	go func() {
		logger.Info("gateway_listening", slog.String("port", cfg.Port), slog.Bool("seed_demo_data", cfg.SeedDemoData))
		if err := httpServer.ListenAndServe(); err != nil && !errors.Is(err, http.ErrServerClosed) {
			errCh <- err
		}
		close(errCh)
	}()

	select {
	case <-ctx.Done():
		logger.Info("gateway_shutting_down")
	case err := <-errCh:
		if err != nil {
			logger.Error("gateway_server_error", slog.String("error", err.Error()))
		}
	}

	shutdownCtx, cancelShutdown := context.WithTimeout(context.Background(), 15*time.Second)
	defer cancelShutdown()

	cancelRelay()
	_ = wsHub.Shutdown(shutdownCtx)
	if err := httpServer.Shutdown(shutdownCtx); err != nil {
		logger.Error("http_shutdown_error", slog.String("error", err.Error()))
	}
	logger.Info("gateway_stopped")
}
