// Command outpost-updates runs the standalone, stdlib-only Expo Updates
// Protocol v1 HTTP service for Outpost mobile dogfooding.
//
// Container deployments (Dockerfile.updates) should explicitly configure
// OUTPOST_UPDATES_LISTEN=0.0.0.0:8080 and OUTPOST_UPDATES_DATA_DIR=/var/lib/outpost-updates
// alongside a mounted public X.509 certificate (OUTPOST_UPDATES_CERT_FILE) and
// Bearer token (OUTPOST_UPDATES_PUBLISH_TOKEN or OUTPOST_UPDATES_PUBLISH_TOKEN_FILE).
package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/updates"
)

const (
	defaultListenAddr = "127.0.0.1:8080"
	defaultDataDir    = "./outpost-updates-data"
	defaultGCInterval = time.Hour
)

type listeningEvent struct {
	Msg  string `json:"msg"`
	Addr string `json:"addr"`
	URL  string `json:"url"`
}

func main() {
	os.Exit(mainExit())
}

func mainExit() int {
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGINT, syscall.SIGTERM)
	defer stop()
	if err := run(ctx, os.Args[1:], os.Stdout, os.Stderr); err != nil {
		fmt.Fprintf(os.Stderr, "outpost-updates: %v\n", err)
		return 1
	}
	return 0
}

func envOrDefault(key, def string) string {
	if v := strings.TrimSpace(os.Getenv(key)); v != "" {
		return v
	}
	return def
}

func envBoolOrDefault(key string, def bool) (bool, error) {
	v := strings.TrimSpace(os.Getenv(key))
	if v == "" {
		return def, nil
	}
	b, err := strconv.ParseBool(v)
	if err != nil {
		return false, fmt.Errorf("invalid %s=%q: %w", key, v, err)
	}
	return b, nil
}

func envDurationOrDefault(key string, def time.Duration) (time.Duration, error) {
	v := strings.TrimSpace(os.Getenv(key))
	if v == "" {
		return def, nil
	}
	d, err := time.ParseDuration(v)
	if err != nil {
		return 0, fmt.Errorf("invalid %s=%q: %w", key, v, err)
	}
	return d, nil
}

func printUsage(w io.Writer) {
	fmt.Fprintln(w, "Usage: outpost-updates [serve] [flags]")
	fmt.Fprintln(w, "Commands:")
	fmt.Fprintln(w, "  serve  Run the Expo Updates Protocol v1 HTTP service (default)")
	fmt.Fprintln(w, "  help   Show this usage message")
	fmt.Fprintln(w, "Container defaults (set in Dockerfile.updates):")
	fmt.Fprintln(w, "  OUTPOST_UPDATES_LISTEN=0.0.0.0:8080")
	fmt.Fprintln(w, "  OUTPOST_UPDATES_DATA_DIR=/var/lib/outpost-updates")
}

func run(parentCtx context.Context, args []string, stdout, stderr io.Writer) error {
	if len(args) > 0 && !strings.HasPrefix(args[0], "-") {
		switch args[0] {
		case "serve":
			return runServe(parentCtx, args[1:], stdout, stderr)
		case "help":
			printUsage(stdout)
			return nil
		default:
			printUsage(stderr)
			return fmt.Errorf("unknown command %q", args[0])
		}
	}
	return runServe(parentCtx, args, stdout, stderr)
}

func runServe(parentCtx context.Context, args []string, stdout, stderr io.Writer) error {
	defaultGC, err := envDurationOrDefault("OUTPOST_UPDATES_GC_INTERVAL", defaultGCInterval)
	if err != nil {
		return err
	}
	defaultAllowInsecureHTTP, err := envBoolOrDefault("OUTPOST_UPDATES_ALLOW_INSECURE_HTTP_ASSET_URLS", false)
	if err != nil {
		return err
	}

	fs := flag.NewFlagSet("outpost-updates", flag.ContinueOnError)
	fs.SetOutput(stderr)

	listenAddr := fs.String("listen", envOrDefault("OUTPOST_UPDATES_LISTEN", defaultListenAddr), "listen address (host:port)")
	dataDir := fs.String("data-dir", envOrDefault("OUTPOST_UPDATES_DATA_DIR", defaultDataDir), "persistent data directory for manifests, assets, state, and staging")
	certFile := fs.String("cert-file", envOrDefault("OUTPOST_UPDATES_CERT_FILE", ""), "path to public X.509 code-signing certificate PEM")
	certPEMFlag := fs.String("cert-pem", envOrDefault("OUTPOST_UPDATES_CERT_PEM", ""), "inline public X.509 code-signing certificate PEM (mutually exclusive with -cert-file)")
	keyID := fs.String("key-id", envOrDefault("OUTPOST_UPDATES_KEY_ID", updates.DefaultKeyID), "expected Expo code-signing keyid")
	publishToken := fs.String("publish-token", envOrDefault("OUTPOST_UPDATES_PUBLISH_TOKEN", ""), "Bearer token protecting publish and state endpoints")
	publishTokenFile := fs.String("publish-token-file", envOrDefault("OUTPOST_UPDATES_PUBLISH_TOKEN_FILE", ""), "file containing Bearer token protecting publish and state endpoints (mutually exclusive with -publish-token)")
	gcInterval := fs.Duration("gc-interval", defaultGC, "periodic asset garbage-collection interval (0 disables background ticker)")
	allowInsecureHTTP := fs.Bool("allow-insecure-http-asset-urls", defaultAllowInsecureHTTP, "allow http:// asset URLs in manifests (local testing only)")

	if err := fs.Parse(args); err != nil {
		return err
	}
	if fs.NArg() > 0 {
		return fmt.Errorf("unexpected positional arguments: %v", fs.Args())
	}
	if *gcInterval < 0 {
		return fmt.Errorf("-gc-interval must be >= 0 (got %s)", *gcInterval)
	}

	certPEM, err := resolveCertificatePEM(*certFile, *certPEMFlag)
	if err != nil {
		return err
	}
	token, err := resolvePublishToken(*publishToken, *publishTokenFile)
	if err != nil {
		return err
	}

	logger := slog.New(slog.NewJSONHandler(stderr, &slog.HandlerOptions{Level: slog.LevelInfo}))

	store, err := updates.OpenFileStore(updates.FileStoreConfig{
		DataDir: *dataDir,
		Logger:  logger,
	})
	if err != nil {
		return fmt.Errorf("open store: %w", err)
	}

	srv, err := updates.NewServer(updates.ServerConfig{
		Store:                      store,
		CertificatePEM:             certPEM,
		KeyID:                      *keyID,
		PublishToken:               token,
		Logger:                     logger,
		TempDir:                    store.StagingDir(),
		AllowInsecureHTTPAssetURLs: *allowInsecureHTTP,
	})
	if err != nil {
		return fmt.Errorf("init server: %w", err)
	}

	ln, err := net.Listen("tcp", *listenAddr)
	if err != nil {
		return fmt.Errorf("listen %s: %w", *listenAddr, err)
	}
	defer func() { _ = ln.Close() }()

	actualAddr := ln.Addr().String()
	// Leave global ReadTimeout and WriteTimeout at 0 so Server's per-endpoint
	// http.ResponseController deadlines (30s for control/manifest endpoints,
	// 10m for bulk asset downloads and publishes) govern transfer lifetimes.
	httpSrv := &http.Server{
		Handler:           srv,
		ReadHeaderTimeout: 10 * time.Second,
		ReadTimeout:       0,
		WriteTimeout:      0,
		IdleTimeout:       120 * time.Second,
		ErrorLog:          log.New(io.Discard, "", 0),
	}

	gcCtx, cancelGC := context.WithCancel(parentCtx)
	gcDone := make(chan struct{})
	if *gcInterval > 0 {
		go func() {
			defer close(gcDone)
			ticker := time.NewTicker(*gcInterval)
			defer ticker.Stop()
			for {
				select {
				case <-gcCtx.Done():
					return
				case <-ticker.C:
					res, gcErr := store.RunGC(gcCtx)
					if gcErr != nil && !errors.Is(gcErr, context.Canceled) {
						logger.Error("background gc failed", "err", gcErr)
						continue
					}
					if res.DeletedAssets > 0 || res.DeletedManifests > 0 {
						logger.Info("background gc completed",
							"deleted_assets", res.DeletedAssets,
							"deleted_manifests", res.DeletedManifests,
							"pinned_assets", res.PinnedAssets,
						)
					}
				}
			}
		}()
	} else {
		close(gcDone)
	}

	serveErrCh := make(chan error, 1)
	go func() {
		err := httpSrv.Serve(ln)
		if errors.Is(err, http.ErrServerClosed) {
			serveErrCh <- nil
			return
		}
		serveErrCh <- err
	}()

	ev := listeningEvent{
		Msg:  "listening",
		Addr: actualAddr,
		URL:  "http://" + actualAddr,
	}
	if err := json.NewEncoder(stdout).Encode(ev); err != nil {
		cancelGC()
		_ = httpSrv.Close()
		<-gcDone
		return err
	}

	var serveErr error
	select {
	case <-parentCtx.Done():
		cancelGC()
		shutdownCtx, cancelShutdown := context.WithTimeout(context.Background(), 5*time.Second)
		_ = httpSrv.Shutdown(shutdownCtx)
		cancelShutdown()
		serveErr = <-serveErrCh
	case serveErr = <-serveErrCh:
		cancelGC()
	}
	<-gcDone
	return serveErr
}

func resolveCertificatePEM(certFile, certPEM string) ([]byte, error) {
	filePath := strings.TrimSpace(certFile)
	inlinePEM := strings.TrimSpace(certPEM)
	if filePath != "" && inlinePEM != "" {
		return nil, errors.New("-cert-file and -cert-pem are mutually exclusive")
	}
	if filePath != "" {
		b, err := os.ReadFile(filePath)
		if err != nil {
			return nil, fmt.Errorf("read -cert-file: %w", err)
		}
		return b, nil
	}
	if inlinePEM != "" {
		return []byte(inlinePEM), nil
	}
	return nil, errors.New("public code-signing certificate is required (-cert-file or -cert-pem)")
}

func resolvePublishToken(token, tokenFile string) (string, error) {
	inline := strings.TrimSpace(token)
	filePath := strings.TrimSpace(tokenFile)
	if inline != "" && filePath != "" {
		return "", errors.New("-publish-token and -publish-token-file are mutually exclusive")
	}
	if filePath != "" {
		b, err := os.ReadFile(filePath)
		if err != nil {
			return "", fmt.Errorf("read -publish-token-file: %w", err)
		}
		trimmed := strings.TrimSpace(string(b))
		if trimmed == "" {
			return "", errors.New("-publish-token-file is empty")
		}
		return trimmed, nil
	}
	if inline != "" {
		return inline, nil
	}
	return "", errors.New("publish bearer token is required (-publish-token or -publish-token-file)")
}
