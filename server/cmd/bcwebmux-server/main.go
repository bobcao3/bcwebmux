package main

import (
	"context"
	"embed"
	"fmt"
	"log/slog"
	"os"
	"os/signal"
	"path/filepath"
	"syscall"

	"bcwebmux/server/internal/server"
)

// zig build stages the generated web asset tree here.
// Keep the directory in the source tree so development and tests always have
// a valid embedded filesystem.
//
//go:embed web
var embeddedAssets embed.FS

func main() {
	level := slog.LevelInfo
	if os.Getenv("BCWEBMUX_DEBUG") == "1" {
		level = slog.LevelDebug
	}
	logger := slog.New(slog.NewJSONHandler(os.Stderr, &slog.HandlerOptions{Level: level}))
	slog.SetDefault(logger)
	// Report the program by name, never by the path it was launched from.
	name := filepath.Base(os.Args[0])
	if len(os.Args) > 1 && os.Args[1] == "auth" {
		if err := server.RunAuth(name, os.Args[2:], logger); err != nil {
			fmt.Fprintf(os.Stderr, "%s: %v\n", name, err)
			os.Exit(1)
		}
		return
	}
	cfg, help, err := server.ParseConfig(os.Args[1:])
	if err != nil {
		fmt.Fprintf(os.Stderr, "%s: %v\n", name, err)
		if len(os.Args) == 1 {
			// A bare run that cannot start is usually a stale or missing config
			// file; show the options rather than a single line of error.
			fmt.Fprint(os.Stderr, server.Usage(name))
		} else {
			fmt.Fprintf(os.Stderr, "(see %s --help)\n", name)
		}
		os.Exit(2)
	}
	if help {
		fmt.Print(server.Usage(name))
		return
	}
	if len(cfg.DaemonOptions) != 0 {
		fmt.Fprintf(os.Stderr, "%s: session options %v must be configured on bcwebmux-sessiond, not the web frontend\n", name, cfg.DaemonOptions)
		os.Exit(2)
	}
	engine, err := connectSessionDaemon(cfg.SessionSocket, logger)
	if err != nil {
		logger.Error("session daemon connection failed", "socket", cfg.SessionSocket, "error", err)
		os.Exit(1)
	}
	cfg.Engine = engine
	cfg.Logger = logger
	cfg.EmbeddedAssets = embeddedAssets
	instance, err := server.New(cfg)
	if err != nil {
		_ = engine.Close()
		logger.Error("server initialization failed", "error", err)
		os.Exit(1)
	}
	logger.Info("server listening", "addresses", instance.Addrs(), "origins", instance.Origins(), "http3", cfg.HTTP3)
	logger.Info("authentication", "state", instance.AuthStatus(), "file", cfg.AuthFile)
	if cfg.FileServiceURL != "" {
		logger.Info("file service", "url", cfg.FileServiceURL, "prefix", cfg.FileServicePrefix)
	}
	if len(cfg.HSTSHosts) > 0 {
		logger.Info("hsts enabled", "hosts", cfg.HSTSHosts)
	}
	for _, warning := range instance.AuthWarnings() {
		logger.Warn("authentication origin unusable", "detail", warning)
	}
	for _, warning := range instance.TLSWarnings() {
		logger.Warn("origin outside the certificate", "detail", warning)
	}
	if !cfg.AuthEnabled {
		logger.Warn("authentication is disabled; the terminal is reachable without a sign-in")
	}
	if cfg.AllowAnyOrigin {
		logger.Warn("Origin checks are disabled; access must be protected by an authenticated forwarder")
	}

	serveErr := make(chan error, 1)
	go func() { serveErr <- instance.Serve() }()
	signals := make(chan os.Signal, 1)
	signal.Notify(signals, syscall.SIGINT, syscall.SIGTERM)
	defer signal.Stop(signals)
	shutdown := func() error {
		ctx, cancel := context.WithTimeout(context.Background(), server.ShutdownTimeout)
		defer cancel()
		return instance.Shutdown(ctx)
	}
	select {
	case err := <-serveErr:
		if err != nil {
			logger.Error("server stopped", "error", err)
		}
		if err := shutdown(); err != nil {
			logger.Error("server shutdown failed", "error", err)
		}
	case sig := <-signals:
		logger.Info("shutdown signal received", "signal", sig.String())
		if err := shutdown(); err != nil {
			logger.Error("server shutdown failed", "error", err)
		}
		if err := <-serveErr; err != nil {
			logger.Error("server stopped", "error", err)
		}
	}
}
