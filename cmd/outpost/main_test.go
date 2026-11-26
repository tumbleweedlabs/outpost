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

	// 3. Verify `outpost bootstrap` CLI initializes first Admin cleanly and fails if already initialized.
	bootDir := t.TempDir()
	bootCmd := exec.Command(binPath, "bootstrap",
		"--email", "cli-admin@example.com",
		"--username", "cliadmin",
		"--password", "cli-bootstrap-password",
	)
	bootCmd.Env = append(os.Environ(),
		"OUTPOST_DATA_DIR="+bootDir,
		"OUTPOST_PUBLIC_URL=http://127.0.0.1:8080",
	)
	bootOut, err := bootCmd.CombinedOutput()
	if err != nil {
		t.Fatalf("outpost bootstrap failed: %v\n%s", err, string(bootOut))
	}
	var bootJSON map[string]any
	if err := json.Unmarshal(bootOut, &bootJSON); err != nil {
		t.Fatalf("decode outpost bootstrap output: %v\n%s", err, string(bootOut))
	}
	if bootJSON["status"] != "initialized" || bootJSON["email"] != "cli-admin@example.com" || bootJSON["is_admin"] != true {
		t.Fatalf("unexpected bootstrap output: %+v", bootJSON)
	}

	// Second bootstrap invocation on same data dir must fail cleanly.
	bootCmd2 := exec.Command(binPath, "bootstrap",
		"--email", "second@example.com",
		"--password", "second-password-123",
	)
	bootCmd2.Env = append(os.Environ(),
		"OUTPOST_DATA_DIR="+bootDir,
		"OUTPOST_PUBLIC_URL=http://127.0.0.1:8080",
	)
	if out2, err := bootCmd2.CombinedOutput(); err == nil {
		t.Fatalf("expected second outpost bootstrap to fail, succeeded with: %s", string(out2))
	}

	// 4. Verify `outpost bootstrap --config outpost.toml` works cleanly when bootstrap keys live in TOML.
	tomlBootDir := t.TempDir()
	tomlCfgPath := filepath.Join(tomlBootDir, "outpost.toml")
	tomlContent := fmt.Sprintf("[data]\ndir = %q\n\n[bootstrap]\nadmin_email = \"toml-admin@example.com\"\nadmin_password = \"toml-bootstrap-password\"\n", tomlBootDir)
	if err := os.WriteFile(tomlCfgPath, []byte(tomlContent), 0o600); err != nil {
		t.Fatalf("write bootstrap toml: %v", err)
	}
	tomlBootCmd := exec.Command(binPath, "bootstrap", "--config", tomlCfgPath)
	tomlBootOut, err := tomlBootCmd.CombinedOutput()
	if err != nil {
		t.Fatalf("outpost bootstrap --config failed: %v\n%s", err, string(tomlBootOut))
	}
	var tomlBootJSON map[string]any
	if err := json.Unmarshal(tomlBootOut, &tomlBootJSON); err != nil {
		t.Fatalf("decode toml bootstrap output: %v\n%s", err, string(tomlBootOut))
	}
	if tomlBootJSON["status"] != "initialized" || tomlBootJSON["email"] != "toml-admin@example.com" {
		t.Fatalf("unexpected toml bootstrap output: %+v", tomlBootJSON)
	}
}
