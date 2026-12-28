package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/rand"
	"crypto/rsa"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/json"
	"encoding/pem"
	"io"
	"math/big"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func writeTestCertFile(t *testing.T, dir string) string {
	t.Helper()
	priv, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatalf("generate rsa key: %v", err)
	}
	now := time.Now().UTC()
	tmpl := &x509.Certificate{
		SerialNumber: big.NewInt(1),
		Subject:      pkix.Name{CommonName: "outpost-updates-cli-test"},
		NotBefore:    now.Add(-time.Hour),
		NotAfter:     now.Add(24 * time.Hour),
		KeyUsage:     x509.KeyUsageDigitalSignature,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageCodeSigning},
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &priv.PublicKey, priv)
	if err != nil {
		t.Fatalf("create certificate: %v", err)
	}
	certPEM := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})
	certPath := filepath.Join(dir, "certificate.pem")
	if err := os.WriteFile(certPath, certPEM, 0o600); err != nil {
		t.Fatalf("write cert file: %v", err)
	}
	return certPath
}

func TestRunServeLifecycleAndPersistence(t *testing.T) {
	t.Parallel()

	tmp := t.TempDir()
	dataDir := filepath.Join(tmp, "data")
	certFile := writeTestCertFile(t, tmp)
	tokenFile := filepath.Join(tmp, "publish.token")
	const token = "cli-test-publish-token"
	if err := os.WriteFile(tokenFile, []byte(token+"\n"), 0o600); err != nil {
		t.Fatalf("write token file: %v", err)
	}

	startInstance := func() (baseURL string, stop func()) {
		ctx, cancel := context.WithCancel(context.Background())
		pr, pw := io.Pipe()
		var stderr bytes.Buffer
		errCh := make(chan error, 1)

		go func() {
			err := run(ctx, []string{
				"serve",
				"-listen", "127.0.0.1:0",
				"-data-dir", dataDir,
				"-cert-file", certFile,
				"-publish-token-file", tokenFile,
				"-gc-interval", "0",
			}, pw, &stderr)
			_ = pw.Close()
			errCh <- err
		}()

		scanner := bufio.NewScanner(pr)
		if !scanner.Scan() {
			cancel()
			err := <-errCh
			t.Fatalf("did not receive listening event (err=%v stderr=%s)", err, stderr.String())
		}
		var ev listeningEvent
		if err := json.Unmarshal(scanner.Bytes(), &ev); err != nil {
			cancel()
			<-errCh
			t.Fatalf("unmarshal listening event %q: %v", scanner.Text(), err)
		}
		if ev.Msg != "listening" || ev.URL == "" {
			cancel()
			<-errCh
			t.Fatalf("unexpected listening event: %+v", ev)
		}

		return ev.URL, func() {
			cancel()
			_ = pr.Close()
			if err := <-errCh; err != nil {
				t.Fatalf("run exited with error: %v\nstderr:\n%s", err, stderr.String())
			}
		}
	}

	// Start instance #1, check /healthz, write a fingerprint, and verify staging dir lives inside dataDir.
	url1, stop1 := startInstance()

	resp, err := http.Get(url1 + "/healthz")
	if err != nil {
		stop1()
		t.Fatalf("GET /healthz: %v", err)
	}
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		stop1()
		t.Fatalf("GET /healthz status = %d, want 200", resp.StatusCode)
	}

	if info, err := os.Stat(filepath.Join(dataDir, "staging")); err != nil || !info.IsDir() {
		stop1()
		t.Fatalf("expected staging dir inside dataDir, stat err=%v", err)
	}

	putBody := `{"fingerprint":"fp-cli-1","buildNumber":35000010,"nativeGitSha":"0123456789abcdef0123456789abcdef01234567","nativeSequence":1}`
	putReq, err := http.NewRequest(http.MethodPut, url1+"/api/fingerprints/ios", strings.NewReader(putBody))
	if err != nil {
		stop1()
		t.Fatalf("new PUT request: %v", err)
	}
	putReq.Header.Set("Authorization", "Bearer "+token)
	putReq.Header.Set("Content-Type", "application/json")
	putResp, err := http.DefaultClient.Do(putReq)
	if err != nil {
		stop1()
		t.Fatalf("PUT /api/fingerprints/ios: %v", err)
	}
	_ = putResp.Body.Close()
	if putResp.StatusCode != http.StatusOK {
		stop1()
		t.Fatalf("PUT /api/fingerprints/ios status = %d, want 200", putResp.StatusCode)
	}

	// Stop instance #1 and restart instance #2 against the same dataDir.
	stop1()
	url2, stop2 := startInstance()
	defer stop2()

	getReq, err := http.NewRequest(http.MethodGet, url2+"/api/fingerprints/ios", nil)
	if err != nil {
		t.Fatalf("new GET request: %v", err)
	}
	getReq.Header.Set("Authorization", "Bearer "+token)
	getResp, err := http.DefaultClient.Do(getReq)
	if err != nil {
		t.Fatalf("GET /api/fingerprints/ios after restart: %v", err)
	}
	defer getResp.Body.Close()
	if getResp.StatusCode != http.StatusOK {
		t.Fatalf("GET /api/fingerprints/ios after restart status = %d, want 200", getResp.StatusCode)
	}
}

func TestRunConfigValidationErrors(t *testing.T) {
	t.Parallel()

	tmp := t.TempDir()
	certFile := writeTestCertFile(t, tmp)

	cases := []struct {
		name string
		args []string
	}{
		{"unknown subcommand", []string{"bogus"}},
		{"missing cert", []string{"-data-dir", tmp, "-publish-token", "tok"}},
		{"missing publish token", []string{"-data-dir", tmp, "-cert-file", certFile}},
		{"both cert-file and cert-pem", []string{"-data-dir", tmp, "-cert-file", certFile, "-cert-pem", "x", "-publish-token", "tok"}},
		{"both publish-token and publish-token-file", []string{"-data-dir", tmp, "-cert-file", certFile, "-publish-token", "tok", "-publish-token-file", certFile}},
		{"negative gc interval", []string{"-data-dir", tmp, "-cert-file", certFile, "-publish-token", "tok", "-gc-interval", "-1s"}},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			var out, errBuf bytes.Buffer
			if err := run(context.Background(), tc.args, &out, &errBuf); err == nil {
				t.Fatalf("expected error for args %v", tc.args)
			}
		})
	}
}
