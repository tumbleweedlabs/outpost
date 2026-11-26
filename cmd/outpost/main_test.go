package main_test

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"syscall"
	"testing"
	"time"
)

func TestPureGoBinaryBuildOpenAPIDumpAndServeShutdown(t *testing.T) {
	t.Parallel()

	binPath := filepath.Join(t.TempDir(), "outpost")
	buildCmd := exec.Command("go", "build", "-o", binPath, ".")
	buildCmd.Env = append(os.Environ(), "CGO_ENABLED=0")
	if out, err := buildCmd.CombinedOutput(); err != nil {
		t.Fatalf("CGO_ENABLED=0 go build failed: %v\n%s", err, string(out))
	}

	// 1. Verify `outpost openapi dump` outputs a valid OpenAPI 3.1 document without needing a DB.
	dumpCmd := exec.Command(binPath, "openapi", "dump")
	dumpOut, err := dumpCmd.CombinedOutput()
	if err != nil {
		t.Fatalf("outpost openapi dump failed: %v\n%s", err, string(dumpOut))
	}
	var spec map[string]any
	if err := json.Unmarshal(dumpOut, &spec); err != nil {
		t.Fatalf("outpost openapi dump produced invalid JSON: %v\n%s", err, string(dumpOut))
	}
	if spec["openapi"] != "3.1.0" {
		t.Fatalf("openapi version = %v, want 3.1.0", spec["openapi"])
	}
	paths, _ := spec["paths"].(map[string]any)
	for _, wantPath := range []string{"/api/v1/meta", "/api/v1/jobs/{id}", "/api/v1/sync/changes", "/api/v1/events"} {
		if _, ok := paths[wantPath]; !ok {
			t.Fatalf("dumped OpenAPI spec missing %s: %v", wantPath, paths)
		}
	}
	components, _ := spec["components"].(map[string]any)
	schemas, _ := components["schemas"].(map[string]any)
	for _, wantSchema := range []string{
		"SSEItemChangedEvent",
		"SSEJobUpdatedEvent",
		"SSESyncStatusEvent",
		"SSEAuthExpiredEvent",
		"SSEResyncRequiredEvent",
	} {
		if _, ok := schemas[wantSchema]; !ok {
			t.Fatalf("dumped OpenAPI spec missing SSE schema %s", wantSchema)
		}
	}

	// 2. Verify `outpost serve` boots cleanly, serves /readyz & /api/v1/meta, and shuts down gracefully on SIGTERM.
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatalf("reserve free port: %v", err)
	}
	addr := ln.Addr().String()
	_ = ln.Close()

	dataDir := t.TempDir()
	ctx, cancel := context.WithTimeout(context.Background(), 20*time.Second)
	defer cancel()

	serveCmd := exec.CommandContext(ctx, binPath, "serve")
	serveCmd.Env = append(os.Environ(),
		"OUTPOST_LISTEN_ADDR="+addr,
		"OUTPOST_DATA_DIR="+dataDir,
		"OUTPOST_PUBLIC_URL=http://"+addr,
		"OUTPOST_INSTANCE_NAME=Subprocess Outpost",
	)
	if err := serveCmd.Start(); err != nil {
		t.Fatalf("start outpost serve: %v", err)
	}

	baseURL := fmt.Sprintf("http://%s", addr)
	client := &http.Client{Timeout: 2 * time.Second}

	deadline := time.Now().Add(10 * time.Second)
	ready := false
	for time.Now().Before(deadline) {
		resp, err := client.Get(baseURL + "/readyz")
		if err == nil {
			_ = resp.Body.Close()
			if resp.StatusCode == http.StatusOK {
				ready = true
				break
			}
		}
		time.Sleep(50 * time.Millisecond)
	}
	if !ready {
		_ = serveCmd.Process.Kill()
		t.Fatalf("outpost serve did not become ready at %s/readyz", baseURL)
	}

	metaResp, err := client.Get(baseURL + "/api/v1/meta")
	if err != nil {
		_ = serveCmd.Process.Kill()
		t.Fatalf("GET /api/v1/meta: %v", err)
	}
	defer metaResp.Body.Close()
	var meta map[string]any
	if err := json.NewDecoder(metaResp.Body).Decode(&meta); err != nil {
		_ = serveCmd.Process.Kill()
		t.Fatalf("decode /api/v1/meta: %v", err)
	}
	if meta["instance_name"] != "Subprocess Outpost" {
		_ = serveCmd.Process.Kill()
		t.Fatalf("meta.instance_name = %v, want Subprocess Outpost", meta["instance_name"])
	}

	if err := serveCmd.Process.Signal(syscall.SIGTERM); err != nil {
		t.Fatalf("send SIGTERM: %v", err)
	}
	if err := serveCmd.Wait(); err != nil {
		t.Fatalf("outpost serve did not exit cleanly on SIGTERM: %v", err)
	}
}
