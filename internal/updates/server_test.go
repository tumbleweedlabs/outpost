package updates_test

import (
	"bytes"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"io"
	"math/big"
	"mime"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"net/textproto"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/updates"
)

type testFixture struct {
	server     *httptest.Server
	store      *tempStore
	privateKey *rsa.PrivateKey
	certPEM    []byte
	token      string
}

const (
	testGitSHA1 = "0123456789abcdef0123456789abcdef01234567"
	testGitSHA2 = "fedcba9876543210fedcba9876543210fedcba98"
)

func newTestCertAndKey(t *testing.T) (*rsa.PrivateKey, []byte) {
	t.Helper()
	return newTestCertAndKeyWithWindow(t, time.Now().Add(-time.Hour), time.Now().Add(24*time.Hour))
}

func newTestCertAndKeyWithWindow(t *testing.T, notBefore, notAfter time.Time) (*rsa.PrivateKey, []byte) {
	t.Helper()
	priv, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatalf("generate rsa key: %v", err)
	}
	tmpl := &x509.Certificate{
		SerialNumber: big.NewInt(1),
		Subject:      pkix.Name{CommonName: "outpost-updates-test"},
		NotBefore:    notBefore,
		NotAfter:     notAfter,
		KeyUsage:     x509.KeyUsageDigitalSignature,
		ExtKeyUsage:  []x509.ExtKeyUsage{x509.ExtKeyUsageCodeSigning},
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &priv.PublicKey, priv)
	if err != nil {
		t.Fatalf("create certificate: %v", err)
	}
	certPEM := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})
	return priv, certPEM
}

func newTestFixture(t *testing.T, opts ...func(*updates.ServerConfig)) *testFixture {
	t.Helper()
	priv, certPEM := newTestCertAndKey(t)
	store, err := newTempStore(t.TempDir())
	if err != nil {
		t.Fatalf("new temp store: %v", err)
	}
	cfg := updates.ServerConfig{
		Store:                      store,
		CertificatePEM:             certPEM,
		PublishToken:               "test-publish-token-secret",
		TempDir:                    t.TempDir(),
		AllowInsecureHTTPAssetURLs: true,
	}
	for _, opt := range opts {
		opt(&cfg)
	}
	srv, err := updates.NewServer(cfg)
	if err != nil {
		t.Fatalf("new server: %v", err)
	}
	ts := httptest.NewServer(srv)
	t.Cleanup(ts.Close)
	return &testFixture{
		server:     ts,
		store:      store,
		privateKey: priv,
		certPEM:    certPEM,
		token:      cfg.PublishToken,
	}
}

func TestHealthz(t *testing.T) {
	t.Parallel()
	f := newTestFixture(t)

	resp, err := http.Get(f.server.URL + "/healthz")
	if err != nil {
		t.Fatalf("GET /healthz: %v", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want %d", resp.StatusCode, http.StatusOK)
	}
	body, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatalf("read body: %v", err)
	}
	if len(body) == 0 {
		t.Fatalf("expected non-empty healthz body")
	}

	// Non-GET/HEAD should return 405.
	postResp, err := http.Post(f.server.URL+"/healthz", "application/json", nil)
	if err != nil {
		t.Fatalf("POST /healthz: %v", err)
	}
	defer postResp.Body.Close()
	if postResp.StatusCode != http.StatusMethodNotAllowed {
		t.Fatalf("POST /healthz status = %d, want %d", postResp.StatusCode, http.StatusMethodNotAllowed)
	}
}

func TestManifestNoUpdateAndHeaderValidation(t *testing.T) {
	t.Parallel()
	f := newTestFixture(t)

	t.Run("no compatible update returns 204 with protocol header and no Content-Type", func(t *testing.T) {
		t.Parallel()
		req, err := http.NewRequest(http.MethodGet, f.server.URL+"/api/manifest", nil)
		if err != nil {
			t.Fatalf("new request: %v", err)
		}
		req.Header.Set("expo-protocol-version", "1")
		req.Header.Set("expo-platform", "ios")
		req.Header.Set("expo-runtime-version", "fp-abc123")
		req.Header.Set("expo-expect-signature", `sig, keyid="main", alg="rsa-v1_5-sha256"`)

		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("do request: %v", err)
		}
		defer resp.Body.Close()

		if resp.StatusCode != http.StatusNoContent {
			t.Fatalf("status = %d, want %d", resp.StatusCode, http.StatusNoContent)
		}
		if got := resp.Header.Get("expo-protocol-version"); got != "1" {
			t.Fatalf("expo-protocol-version = %q, want %q", got, "1")
		}
		if ct := resp.Header.Values("Content-Type"); len(ct) != 0 {
			t.Fatalf("expected no Content-Type header on 204, got %v", ct)
		}
		body, err := io.ReadAll(resp.Body)
		if err != nil {
			t.Fatalf("read body: %v", err)
		}
		if len(body) != 0 {
			t.Fatalf("expected empty body on 204, got %q", string(body))
		}
	})

	cases := []struct {
		name    string
		headers map[string]string
		want    int
	}{
		{
			name:    "missing protocol version",
			headers: map[string]string{"expo-platform": "ios", "expo-runtime-version": "fp-1"},
			want:    http.StatusBadRequest,
		},
		{
			name:    "missing platform",
			headers: map[string]string{"expo-protocol-version": "1", "expo-runtime-version": "fp-1"},
			want:    http.StatusBadRequest,
		},
		{
			name:    "invalid current update id",
			headers: map[string]string{"expo-protocol-version": "1", "expo-platform": "ios", "expo-runtime-version": "fp-1", "expo-current-update-id": "not-a-uuid"},
			want:    http.StatusBadRequest,
		},
		{
			name:    "invalid embedded update id",
			headers: map[string]string{"expo-protocol-version": "1", "expo-platform": "ios", "expo-runtime-version": "fp-1", "expo-embedded-update-id": "not-a-uuid"},
			want:    http.StatusBadRequest,
		},
		{
			name:    "unsupported platform",
			headers: map[string]string{"expo-protocol-version": "1", "expo-platform": "web", "expo-runtime-version": "fp-1"},
			want:    http.StatusBadRequest,
		},
		{
			name:    "missing runtime version",
			headers: map[string]string{"expo-protocol-version": "1", "expo-platform": "android"},
			want:    http.StatusBadRequest,
		},
		{
			name:    "unsupported protocol version",
			headers: map[string]string{"expo-protocol-version": "2", "expo-platform": "ios", "expo-runtime-version": "fp-1"},
			want:    http.StatusBadRequest,
		},
		{
			name:    "invalid runtime version with traversal",
			headers: map[string]string{"expo-protocol-version": "1", "expo-platform": "ios", "expo-runtime-version": "../bad"},
			want:    http.StatusBadRequest,
		},
		{
			name:    "unsupported expect-signature alg",
			headers: map[string]string{"expo-protocol-version": "1", "expo-platform": "ios", "expo-runtime-version": "fp-1", "expo-expect-signature": `sig, keyid="main", alg="rsa-v1_5-sha512"`},
			want:    http.StatusBadRequest,
		},
		{
			name:    "unsupported expect-signature keyid",
			headers: map[string]string{"expo-protocol-version": "1", "expo-platform": "ios", "expo-runtime-version": "fp-1", "expo-expect-signature": `sig, keyid="other", alg="rsa-v1_5-sha256"`},
			want:    http.StatusBadRequest,
		},
		{
			name:    "malformed expect-signature SFV",
			headers: map[string]string{"expo-protocol-version": "1", "expo-platform": "ios", "expo-runtime-version": "fp-1", "expo-expect-signature": `sig=:abc:, keyid="main"`},
			want:    http.StatusBadRequest,
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			req, err := http.NewRequest(http.MethodGet, f.server.URL+"/api/manifest", nil)
			if err != nil {
				t.Fatalf("new request: %v", err)
			}
			for k, v := range tc.headers {
				req.Header.Set(k, v)
			}
			resp, err := http.DefaultClient.Do(req)
			if err != nil {
				t.Fatalf("do request: %v", err)
			}
			defer resp.Body.Close()
			if resp.StatusCode != tc.want {
				body, _ := io.ReadAll(resp.Body)
				t.Fatalf("status = %d, want %d (body=%s)", resp.StatusCode, tc.want, string(body))
			}
		})
	}
}

type testAsset struct {
	key           string
	contentType   string
	fileExtension string
	data          []byte
}

func (a testAsset) sha256Hex() string {
	sum := sha256.Sum256(a.data)
	return hex.EncodeToString(sum[:])
}

func (a testAsset) sha256Base64URL() string {
	sum := sha256.Sum256(a.data)
	return base64.RawURLEncoding.EncodeToString(sum[:])
}

type testPublishInput struct {
	platform        string
	runtimeVersion  string
	updateID        string
	gitSHA          string
	publishSequence int64
	createdAt       string
	launchAsset     testAsset
	assets          []testAsset
	idempotencyKey  string
	// optional overrides to test tampered/mismatched cases
	overrideMetadata *updates.PublishMetadata
	overrideManifest []byte
	overrideSig      string
	overrideAssets   map[string][]byte
	omitAssetSHA     string
	extraAsset       *struct {
		sha  string
		data []byte
	}
}

func buildPublishMultipart(t *testing.T, baseURL string, priv *rsa.PrivateKey, in testPublishInput) (body *bytes.Buffer, contentType string, rawManifest []byte, sigHeader string) {
	t.Helper()
	if in.createdAt == "" {
		in.createdAt = "2026-12-28T07:30:00.000Z"
	}

	makeManifestAsset := func(a testAsset) updates.ManifestAsset {
		return updates.ManifestAsset{
			Hash:          a.sha256Base64URL(),
			Key:           a.key,
			ContentType:   a.contentType,
			FileExtension: a.fileExtension,
			URL:           baseURL + "/api/assets/" + a.sha256Hex(),
		}
	}

	assetsList := make([]updates.ManifestAsset, 0, len(in.assets))
	for _, a := range in.assets {
		assetsList = append(assetsList, makeManifestAsset(a))
	}

	manifest := updates.Manifest{
		ID:             in.updateID,
		CreatedAt:      in.createdAt,
		RuntimeVersion: in.runtimeVersion,
		LaunchAsset:    makeManifestAsset(in.launchAsset),
		Assets:         assetsList,
		Metadata:       map[string]any{},
		Extra: updates.ManifestExtra{
			ExpoClient: updates.ExpoClientExtra{
				Extra: updates.ExpoClientInnerExtra{
					OutpostBuild: updates.OutpostBuildExtra{
						GitSHA:          in.gitSHA,
						Platform:        updates.Platform(in.platform),
						PublishSequence: in.publishSequence,
					},
				},
			},
		},
	}

	var err error
	if in.overrideManifest != nil {
		rawManifest = in.overrideManifest
	} else {
		// Deliberately add pretty-printed whitespace to prove the server serves
		// the exact pre-signed bytes without re-marshaling.
		rawManifest, err = json.MarshalIndent(manifest, "", "  ")
		if err != nil {
			t.Fatalf("marshal manifest: %v", err)
		}
	}

	if in.overrideSig != "" {
		sigHeader = in.overrideSig
	} else {
		sigHeader = signManifestForTest(t, priv, rawManifest, "main", "rsa-v1_5-sha256")
	}

	meta := updates.PublishMetadata{
		Platform:        updates.Platform(in.platform),
		RuntimeVersion:  in.runtimeVersion,
		UpdateID:        in.updateID,
		GitSHA:          in.gitSHA,
		PublishSequence: in.publishSequence,
		Signature:       sigHeader,
	}
	if in.overrideMetadata != nil {
		meta = *in.overrideMetadata
	}
	metaBytes, err := json.Marshal(meta)
	if err != nil {
		t.Fatalf("marshal metadata: %v", err)
	}

	body = &bytes.Buffer{}
	mw := multipart.NewWriter(body)

	writePart := func(name, ct string, data []byte) {
		h := make(textproto.MIMEHeader)
		h.Set("Content-Disposition", fmt.Sprintf(`form-data; name="%s"`, name))
		if ct != "" {
			h.Set("Content-Type", ct)
		}
		pw, err := mw.CreatePart(h)
		if err != nil {
			t.Fatalf("create part %s: %v", name, err)
		}
		if _, err := pw.Write(data); err != nil {
			t.Fatalf("write part %s: %v", name, err)
		}
	}

	writePart("metadata", "application/json", metaBytes)
	writePart("manifest", "application/json", rawManifest)

	allAssets := append([]testAsset{in.launchAsset}, in.assets...)
	seen := make(map[string]bool)
	for _, a := range allAssets {
		sha := a.sha256Hex()
		if seen[sha] || sha == in.omitAssetSHA {
			continue
		}
		seen[sha] = true
		data := a.data
		if override, ok := in.overrideAssets[sha]; ok {
			data = override
		}
		writePart("asset:"+sha, a.contentType, data)
	}
	if in.extraAsset != nil {
		writePart("asset:"+in.extraAsset.sha, "application/octet-stream", in.extraAsset.data)
	}

	if err := mw.Close(); err != nil {
		t.Fatalf("close multipart writer: %v", err)
	}
	return body, mw.FormDataContentType(), rawManifest, sigHeader
}

func doPublish(t *testing.T, f *testFixture, token string, in testPublishInput) (*http.Response, []byte, string) {
	t.Helper()
	body, ct, rawManifest, sig := buildPublishMultipart(t, f.server.URL, f.privateKey, in)
	req, err := http.NewRequest(http.MethodPost, f.server.URL+"/api/publish", body)
	if err != nil {
		t.Fatalf("new publish req: %v", err)
	}
	req.Header.Set("Content-Type", ct)
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	if in.idempotencyKey != "" {
		req.Header.Set("Idempotency-Key", in.idempotencyKey)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("do publish: %v", err)
	}
	return resp, rawManifest, sig
}

func TestPublishAuthAndSizeLimits(t *testing.T) {
	t.Parallel()

	t.Run("rejects missing and invalid bearer auth", func(t *testing.T) {
		t.Parallel()
		f := newTestFixture(t)
		in := testPublishInput{
			platform:        "ios",
			runtimeVersion:  "fp-auth",
			updateID:        "550e8400-e29b-41d4-a716-446655440001",
			gitSHA:          testGitSHA1,
			publishSequence: 1,
			launchAsset:     testAsset{key: "bundle", contentType: "application/javascript", fileExtension: ".hbc", data: []byte("console.log(1)")},
		}

		for _, authHeader := range []string{"", "Basic dXNlcjpwYXNz", "Bearer ", "Bearer wrong-token", "Bearer test-publish-token-secret-extra"} {
			body, ct, _, _ := buildPublishMultipart(t, f.server.URL, f.privateKey, in)
			req, err := http.NewRequest(http.MethodPost, f.server.URL+"/api/publish", body)
			if err != nil {
				t.Fatalf("new request: %v", err)
			}
			req.Header.Set("Content-Type", ct)
			if authHeader != "" {
				req.Header.Set("Authorization", authHeader)
			}
			resp, err := http.DefaultClient.Do(req)
			if err != nil {
				t.Fatalf("do request: %v", err)
			}
			_ = resp.Body.Close()
			if resp.StatusCode != http.StatusUnauthorized {
				t.Fatalf("auth=%q status = %d, want %d", authHeader, resp.StatusCode, http.StatusUnauthorized)
			}
		}
	})

	t.Run("rejects wrong content-type", func(t *testing.T) {
		t.Parallel()
		f := newTestFixture(t)
		req, err := http.NewRequest(http.MethodPost, f.server.URL+"/api/publish", strings.NewReader(`{}`))
		if err != nil {
			t.Fatalf("new request: %v", err)
		}
		req.Header.Set("Authorization", "Bearer "+f.token)
		req.Header.Set("Content-Type", "application/json")
		resp, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("do request: %v", err)
		}
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusUnsupportedMediaType {
			t.Fatalf("status = %d, want %d", resp.StatusCode, http.StatusUnsupportedMediaType)
		}
	})

	t.Run("enforces per-asset size limit", func(t *testing.T) {
		t.Parallel()
		f := newTestFixture(t, func(cfg *updates.ServerConfig) {
			cfg.MaxAssetBytes = 64
		})
		in := testPublishInput{
			platform:        "ios",
			runtimeVersion:  "fp-size",
			updateID:        "550e8400-e29b-41d4-a716-446655440002",
			gitSHA:          testGitSHA1,
			publishSequence: 1,
			launchAsset:     testAsset{key: "bundle", contentType: "application/javascript", fileExtension: ".hbc", data: bytes.Repeat([]byte("a"), 65)},
		}
		resp, _, _ := doPublish(t, f, f.token, in)
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusRequestEntityTooLarge {
			b, _ := io.ReadAll(resp.Body)
			t.Fatalf("status = %d, want %d (body=%s)", resp.StatusCode, http.StatusRequestEntityTooLarge, string(b))
		}
	})

	t.Run("enforces total request body size limit", func(t *testing.T) {
		t.Parallel()
		f := newTestFixture(t, func(cfg *updates.ServerConfig) {
			cfg.MaxRequestBodyBytes = 512
		})
		in := testPublishInput{
			platform:        "ios",
			runtimeVersion:  "fp-size-req",
			updateID:        "550e8400-e29b-41d4-a716-446655440003",
			gitSHA:          testGitSHA1,
			publishSequence: 1,
			launchAsset:     testAsset{key: "bundle", contentType: "application/javascript", fileExtension: ".hbc", data: bytes.Repeat([]byte("b"), 1024)},
		}
		resp, _, _ := doPublish(t, f, f.token, in)
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusRequestEntityTooLarge {
			b, _ := io.ReadAll(resp.Body)
			t.Fatalf("status = %d, want %d (body=%s)", resp.StatusCode, http.StatusRequestEntityTooLarge, string(b))
		}
	})
}

func TestPublishAndManifestDelivery(t *testing.T) {
	t.Parallel()
	f := newTestFixture(t)

	bundle := testAsset{
		key:           "launch-bundle",
		contentType:   "application/javascript",
		fileExtension: ".hbc",
		data:          []byte("console.log('hello outpost ota');"),
	}
	logo := testAsset{
		key:           "logo-asset",
		contentType:   "image/png",
		fileExtension: ".png",
		data:          []byte("\x89PNG\r\n\x1a\nfake-png-payload"),
	}

	updateID := "550e8400-e29b-41d4-a716-446655440010"
	pubResp, rawManifest, expectedSig := doPublish(t, f, f.token, testPublishInput{
		platform:        "ios",
		runtimeVersion:  "fp-ios-001",
		updateID:        updateID,
		gitSHA:          "0123456789abcdef0123456789abcdef01234567",
		publishSequence: 1,
		launchAsset:     bundle,
		assets:          []testAsset{logo},
		idempotencyKey:  "publish-ios-1",
	})
	defer pubResp.Body.Close()
	if pubResp.StatusCode != http.StatusOK {
		b, _ := io.ReadAll(pubResp.Body)
		t.Fatalf("publish status = %d, want %d (body=%s)", pubResp.StatusCode, http.StatusOK, string(b))
	}

	// Fetch manifest for iOS fp-ios-001 -> 200 OK multipart/mixed.
	req, err := http.NewRequest(http.MethodGet, f.server.URL+"/api/manifest", nil)
	if err != nil {
		t.Fatalf("new manifest req: %v", err)
	}
	req.Header.Set("expo-protocol-version", "1")
	req.Header.Set("expo-platform", "ios")
	req.Header.Set("expo-runtime-version", "fp-ios-001")
	req.Header.Set("expo-embedded-update-id", "550e8400-e29b-41d4-a716-446655440000")
	req.Header.Set("expo-current-update-id", "550e8400-e29b-41d4-a716-446655440000")
	req.Header.Set("expo-expect-signature", `sig, keyid="main", alg="rsa-v1_5-sha256"`)

	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("GET /api/manifest: %v", err)
	}
	defer resp.Body.Close()

	if resp.StatusCode != http.StatusOK {
		b, _ := io.ReadAll(resp.Body)
		t.Fatalf("manifest status = %d, want %d (body=%s)", resp.StatusCode, http.StatusOK, string(b))
	}
	if got := resp.Header.Get("expo-protocol-version"); got != "1" {
		t.Fatalf("expo-protocol-version = %q, want 1", got)
	}
	if got := resp.Header.Get("expo-sfv-version"); got != "0" {
		t.Fatalf("expo-sfv-version = %q, want 0", got)
	}
	if got := resp.Header.Get("cache-control"); got != "private, max-age=0" {
		t.Fatalf("cache-control = %q, want private, max-age=0", got)
	}

	mediaType, params, err := mime.ParseMediaType(resp.Header.Get("Content-Type"))
	if err != nil {
		t.Fatalf("parse Content-Type %q: %v", resp.Header.Get("Content-Type"), err)
	}
	if mediaType != "multipart/mixed" {
		t.Fatalf("media type = %q, want multipart/mixed", mediaType)
	}
	boundary := params["boundary"]
	if boundary == "" {
		t.Fatalf("expected non-empty multipart boundary")
	}

	mr := multipart.NewReader(resp.Body, boundary)
	part, err := mr.NextPart()
	if err != nil {
		t.Fatalf("read first multipart part: %v", err)
	}
	if got := part.Header.Get("Content-Disposition"); got != `form-data; name="manifest"` {
		t.Fatalf("part Content-Disposition = %q, want %q", got, `form-data; name="manifest"`)
	}
	if got := part.Header.Get("Content-Type"); got != "application/json" {
		t.Fatalf("part Content-Type = %q, want application/json", got)
	}
	gotSig := part.Header.Get("expo-signature")
	if gotSig != expectedSig {
		t.Fatalf("part expo-signature = %q, want %q", gotSig, expectedSig)
	}
	partBytes, err := io.ReadAll(part)
	if err != nil {
		t.Fatalf("read manifest part body: %v", err)
	}
	if !bytes.Equal(partBytes, rawManifest) {
		t.Fatalf("served manifest bytes differ from exact pre-signed bytes:\ngot:  %s\nwant: %s", string(partBytes), string(rawManifest))
	}
	pub, err := updates.ParseRSAPublicKeyFromCertPEM(f.certPEM)
	if err != nil {
		t.Fatalf("parse cert: %v", err)
	}
	if _, err := updates.VerifyManifestSignature(pub, "main", gotSig, partBytes); err != nil {
		t.Fatalf("served manifest failed independent RSA verification: %v", err)
	}
	if _, err := mr.NextPart(); err != io.EOF {
		t.Fatalf("expected exactly one multipart part, got err=%v", err)
	}

	// Already on current update ID (case-insensitive UUID) -> 204 No Content with expo-protocol-version: 1 and no Content-Type.
	curReq, err := http.NewRequest(http.MethodGet, f.server.URL+"/api/manifest", nil)
	if err != nil {
		t.Fatalf("new current req: %v", err)
	}
	curReq.Header.Set("expo-protocol-version", "1")
	curReq.Header.Set("expo-platform", "ios")
	curReq.Header.Set("expo-runtime-version", "fp-ios-001")
	curReq.Header.Set("expo-current-update-id", strings.ToUpper(updateID))

	curResp, err := http.DefaultClient.Do(curReq)
	if err != nil {
		t.Fatalf("GET /api/manifest current: %v", err)
	}
	defer curResp.Body.Close()
	if curResp.StatusCode != http.StatusNoContent {
		t.Fatalf("current update status = %d, want %d", curResp.StatusCode, http.StatusNoContent)
	}
	if got := curResp.Header.Get("expo-protocol-version"); got != "1" {
		t.Fatalf("204 expo-protocol-version = %q, want 1", got)
	}
	if ct := curResp.Header.Values("Content-Type"); len(ct) != 0 {
		t.Fatalf("expected no Content-Type on 204 current response, got %v", ct)
	}
	curBody, err := io.ReadAll(curResp.Body)
	if err != nil {
		t.Fatalf("read 204 body: %v", err)
	}
	if len(curBody) != 0 {
		t.Fatalf("expected empty body on 204, got %q", string(curBody))
	}

	// Different platform -> 204 No Content.
	andReq, err := http.NewRequest(http.MethodGet, f.server.URL+"/api/manifest", nil)
	if err != nil {
		t.Fatalf("new android req: %v", err)
	}
	andReq.Header.Set("expo-protocol-version", "1")
	andReq.Header.Set("expo-platform", "android")
	andReq.Header.Set("expo-runtime-version", "fp-ios-001")
	andResp, err := http.DefaultClient.Do(andReq)
	if err != nil {
		t.Fatalf("GET /api/manifest android: %v", err)
	}
	defer andResp.Body.Close()
	if andResp.StatusCode != http.StatusNoContent {
		t.Fatalf("android status = %d, want %d", andResp.StatusCode, http.StatusNoContent)
	}
}

func TestPublishValidationAndSecurityRejections(t *testing.T) {
	t.Parallel()
	f := newTestFixture(t)
	otherPriv, _ := newTestCertAndKey(t)

	bundle := testAsset{
		key:           "launch-bundle",
		contentType:   "application/javascript",
		fileExtension: ".hbc",
		data:          []byte("console.log('valid bundle');"),
	}
	baseIn := func() testPublishInput {
		return testPublishInput{
			platform:        "ios",
			runtimeVersion:  "fp-sec-1",
			updateID:        "550e8400-e29b-41d4-a716-446655440100",
			gitSHA:          testGitSHA1,
			publishSequence: 10,
			launchAsset:     bundle,
		}
	}

	t.Run("tampered signature signed by wrong private key", func(t *testing.T) {
		t.Parallel()
		in := baseIn()
		_, _, rawManifest, _ := buildPublishMultipart(t, f.server.URL, f.privateKey, in)
		in.overrideManifest = rawManifest
		in.overrideSig = signManifestForTest(t, otherPriv, rawManifest, "main", "rsa-v1_5-sha256")
		resp, _, _ := doPublish(t, f, f.token, in)
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusBadRequest {
			t.Fatalf("status = %d, want %d", resp.StatusCode, http.StatusBadRequest)
		}
	})

	t.Run("tampered manifest bytes after signing", func(t *testing.T) {
		t.Parallel()
		in := baseIn()
		_, _, rawManifest, validSig := buildPublishMultipart(t, f.server.URL, f.privateKey, in)
		in.overrideManifest = slices.Concat(rawManifest, []byte{' '})
		in.overrideSig = validSig
		resp, _, _ := doPublish(t, f, f.token, in)
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusBadRequest {
			t.Fatalf("status = %d, want %d", resp.StatusCode, http.StatusBadRequest)
		}
	})

	t.Run("mismatched outer metadata fields rejected", func(t *testing.T) {
		t.Parallel()
		in := baseIn()
		_, _, rawManifest, validSig := buildPublishMultipart(t, f.server.URL, f.privateKey, in)
		mismatches := []struct {
			name string
			mod  func(*updates.PublishMetadata)
		}{
			{"platform", func(m *updates.PublishMetadata) { m.Platform = updates.PlatformAndroid }},
			{"runtimeVersion", func(m *updates.PublishMetadata) { m.RuntimeVersion = "fp-other" }},
			{"updateId", func(m *updates.PublishMetadata) { m.UpdateID = "550e8400-e29b-41d4-a716-446655440999" }},
			{"gitSha", func(m *updates.PublishMetadata) { m.GitSHA = testGitSHA2 }},
			{"publishSequence", func(m *updates.PublishMetadata) { m.PublishSequence = 99 }},
		}
		for _, tc := range mismatches {
			meta := updates.PublishMetadata{
				Platform:        updates.PlatformIOS,
				RuntimeVersion:  in.runtimeVersion,
				UpdateID:        in.updateID,
				GitSHA:          in.gitSHA,
				PublishSequence: in.publishSequence,
				Signature:       validSig,
			}
			tc.mod(&meta)
			caseIn := baseIn()
			caseIn.overrideManifest = rawManifest
			caseIn.overrideSig = validSig
			caseIn.overrideMetadata = &meta
			resp, _, _ := doPublish(t, f, f.token, caseIn)
			_ = resp.Body.Close()
			if resp.StatusCode != http.StatusBadRequest {
				t.Fatalf("mismatch %s: status = %d, want %d", tc.name, resp.StatusCode, http.StatusBadRequest)
			}
		}
	})

	t.Run("tampered asset bytes digest mismatch rejected", func(t *testing.T) {
		t.Parallel()
		in := baseIn()
		in.overrideAssets = map[string][]byte{
			bundle.sha256Hex(): []byte("corrupted bundle content"),
		}
		resp, _, _ := doPublish(t, f, f.token, in)
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusBadRequest {
			t.Fatalf("status = %d, want %d", resp.StatusCode, http.StatusBadRequest)
		}
	})

	t.Run("manifest base64url hash mismatch against url hex rejected", func(t *testing.T) {
		t.Parallel()
		in := baseIn()
		badManifest := updates.Manifest{
			ID:             in.updateID,
			CreatedAt:      "2026-12-28T07:30:00Z",
			RuntimeVersion: in.runtimeVersion,
			LaunchAsset: updates.ManifestAsset{
				Hash:        base64.RawURLEncoding.EncodeToString(bytes.Repeat([]byte{0x42}, 32)),
				Key:         bundle.key,
				ContentType: bundle.contentType,
				URL:         f.server.URL + "/api/assets/" + bundle.sha256Hex(),
			},
			Assets:   []updates.ManifestAsset{},
			Metadata: map[string]any{},
			Extra: updates.ManifestExtra{
				ExpoClient: updates.ExpoClientExtra{
					Extra: updates.ExpoClientInnerExtra{
						OutpostBuild: updates.OutpostBuildExtra{
							GitSHA:          in.gitSHA,
							Platform:        updates.PlatformIOS,
							PublishSequence: in.publishSequence,
						},
					},
				},
			},
		}
		raw, err := json.Marshal(badManifest)
		if err != nil {
			t.Fatalf("marshal bad manifest: %v", err)
		}
		in.overrideManifest = raw
		resp, _, _ := doPublish(t, f, f.token, in)
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusBadRequest {
			t.Fatalf("status = %d, want %d", resp.StatusCode, http.StatusBadRequest)
		}
	})

	t.Run("missing referenced asset rejected", func(t *testing.T) {
		t.Parallel()
		in := baseIn()
		in.omitAssetSHA = bundle.sha256Hex()
		resp, _, _ := doPublish(t, f, f.token, in)
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusBadRequest {
			t.Fatalf("status = %d, want %d", resp.StatusCode, http.StatusBadRequest)
		}
	})

	t.Run("extra unreferenced asset rejected", func(t *testing.T) {
		t.Parallel()
		in := baseIn()
		extraData := []byte("unreferenced asset")
		sum := sha256.Sum256(extraData)
		in.extraAsset = &struct {
			sha  string
			data []byte
		}{sha: hex.EncodeToString(sum[:]), data: extraData}
		resp, _, _ := doPublish(t, f, f.token, in)
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusBadRequest {
			t.Fatalf("status = %d, want %d", resp.StatusCode, http.StatusBadRequest)
		}
	})

	t.Run("monotonic sequence and idempotency key semantics", func(t *testing.T) {
		t.Parallel()
		fx := newTestFixture(t)
		in1 := baseIn()
		in1.publishSequence = 5
		in1.idempotencyKey = "idem-5"
		r1, _, _ := doPublish(t, fx, fx.token, in1)
		_ = r1.Body.Close()
		if r1.StatusCode != http.StatusOK {
			t.Fatalf("first publish status = %d, want 200", r1.StatusCode)
		}

		// Exact idempotent retry succeeds.
		rRetry, _, _ := doPublish(t, fx, fx.token, in1)
		_ = rRetry.Body.Close()
		if rRetry.StatusCode != http.StatusOK {
			t.Fatalf("idempotent retry status = %d, want 200", rRetry.StatusCode)
		}

		// Reusing same Idempotency-Key for a different payload -> 409.
		inConflict := baseIn()
		inConflict.publishSequence = 6
		inConflict.updateID = "550e8400-e29b-41d4-a716-446655440101"
		inConflict.idempotencyKey = "idem-5"
		rConf, _, _ := doPublish(t, fx, fx.token, inConflict)
		_ = rConf.Body.Close()
		if rConf.StatusCode != http.StatusConflict {
			t.Fatalf("idempotency conflict status = %d, want 409", rConf.StatusCode)
		}

		// Replayed / lower publishSequence without matching idempotency key -> 409.
		inStale := baseIn()
		inStale.publishSequence = 5
		inStale.updateID = "550e8400-e29b-41d4-a716-446655440102"
		inStale.idempotencyKey = "idem-stale"
		rStale, _, _ := doPublish(t, fx, fx.token, inStale)
		_ = rStale.Body.Close()
		if rStale.StatusCode != http.StatusConflict {
			t.Fatalf("stale sequence status = %d, want 409", rStale.StatusCode)
		}
	})
}

func TestAssetServingAndPathTraversalValidation(t *testing.T) {
	t.Parallel()
	f := newTestFixture(t)

	bundle := testAsset{
		key:           "launch",
		contentType:   "application/javascript",
		fileExtension: ".hbc",
		data:          []byte("hermes-bytecode-bytes"),
	}
	icon := testAsset{
		key:           "icon",
		contentType:   "image/png",
		fileExtension: ".png",
		data:          []byte("\x89PNG\r\n\x1a\nicon-data"),
	}

	pubResp, _, _ := doPublish(t, f, f.token, testPublishInput{
		platform:        "android",
		runtimeVersion:  "fp-android-1",
		updateID:        "550e8400-e29b-41d4-a716-446655440200",
		gitSHA:          testGitSHA2,
		publishSequence: 1,
		launchAsset:     bundle,
		assets:          []testAsset{icon},
	})
	_ = pubResp.Body.Close()
	if pubResp.StatusCode != http.StatusOK {
		t.Fatalf("publish status = %d, want 200", pubResp.StatusCode)
	}

	// Valid asset fetch returns immutable headers, stored MIME type, and exact bytes.
	for _, a := range []testAsset{bundle, icon} {
		resp, err := http.Get(f.server.URL + "/api/assets/" + a.sha256Hex())
		if err != nil {
			t.Fatalf("GET asset %s: %v", a.key, err)
		}
		gotBytes, err := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		if err != nil {
			t.Fatalf("read asset %s: %v", a.key, err)
		}
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("asset %s status = %d, want 200", a.key, resp.StatusCode)
		}
		if got := resp.Header.Get("Content-Type"); got != a.contentType {
			t.Fatalf("asset %s Content-Type = %q, want %q", a.key, got, a.contentType)
		}
		if got := resp.Header.Get("Cache-Control"); got != "public, max-age=31536000, immutable" {
			t.Fatalf("asset %s Cache-Control = %q, want immutable header", a.key, got)
		}
		if !bytes.Equal(gotBytes, a.data) {
			t.Fatalf("asset %s bytes mismatch", a.key)
		}
	}

	// Unknown valid 64-char hex digest -> 404.
	unknownSHA := strings.Repeat("a", 64)
	notFoundResp, err := http.Get(f.server.URL + "/api/assets/" + unknownSHA)
	if err != nil {
		t.Fatalf("GET unknown asset: %v", err)
	}
	_ = notFoundResp.Body.Close()
	if notFoundResp.StatusCode != http.StatusNotFound {
		t.Fatalf("unknown asset status = %d, want 404", notFoundResp.StatusCode)
	}

	// Path traversal, uppercase hex, malformed lengths, and percent-encoded paths -> 400 (no redirects!).
	noRedirectClient := &http.Client{
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
	badPaths := []string{
		"/api/assets/",
		"/api/assets/not-a-hex-digest",
		"/api/assets/" + strings.ToUpper(bundle.sha256Hex()),
		"/api/assets/" + bundle.sha256Hex() + "0",
		"/api/assets/" + bundle.sha256Hex()[:63],
		"/api/assets/../../etc/passwd",
		"/api/assets/%2e%2e/%2e%2e/etc/passwd",
		"/api/assets/" + bundle.sha256Hex() + "/extra",
	}
	for _, p := range badPaths {
		resp, err := noRedirectClient.Get(f.server.URL + p)
		if err != nil {
			t.Fatalf("GET %s: %v", p, err)
		}
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusBadRequest {
			t.Fatalf("GET %s status = %d, want 400", p, resp.StatusCode)
		}
	}
}

func TestPublishRejectsInvalidManifestSchemaAndOversizeManifest(t *testing.T) {
	t.Parallel()

	t.Run("rejects oversize manifest part", func(t *testing.T) {
		t.Parallel()
		f := newTestFixture(t, func(cfg *updates.ServerConfig) {
			cfg.MaxManifestBytes = 128
		})
		in := testPublishInput{
			platform:        "ios",
			runtimeVersion:  "fp-manifest-size",
			updateID:        "550e8400-e29b-41d4-a716-446655440300",
			gitSHA:          testGitSHA1,
			publishSequence: 1,
			launchAsset:     testAsset{key: "bundle", contentType: "application/javascript", fileExtension: ".hbc", data: []byte("ok")},
		}
		resp, _, _ := doPublish(t, f, f.token, in)
		defer resp.Body.Close()
		if resp.StatusCode != http.StatusRequestEntityTooLarge {
			t.Fatalf("status = %d, want %d", resp.StatusCode, http.StatusRequestEntityTooLarge)
		}
	})

	t.Run("rejects invalid createdAt and padded base64url hash", func(t *testing.T) {
		t.Parallel()
		f := newTestFixture(t)
		bundle := testAsset{key: "bundle", contentType: "application/javascript", fileExtension: ".hbc", data: []byte("bundle")}

		badCreatedAt := testPublishInput{
			platform:        "ios",
			runtimeVersion:  "fp-schema",
			updateID:        "550e8400-e29b-41d4-a716-446655440301",
			gitSHA:          testGitSHA1,
			publishSequence: 1,
			createdAt:       "not-a-timestamp",
			launchAsset:     bundle,
		}
		resp1, _, _ := doPublish(t, f, f.token, badCreatedAt)
		_ = resp1.Body.Close()
		if resp1.StatusCode != http.StatusBadRequest {
			t.Fatalf("invalid createdAt status = %d, want 400", resp1.StatusCode)
		}

		// Padded Base64URL hash (ending with '=') must be rejected.
		sum := sha256.Sum256(bundle.data)
		paddedHash := base64.URLEncoding.EncodeToString(sum[:])
		badManifest := updates.Manifest{
			ID:             "550e8400-e29b-41d4-a716-446655440302",
			CreatedAt:      "2026-12-28T07:30:00Z",
			RuntimeVersion: "fp-schema",
			LaunchAsset: updates.ManifestAsset{
				Hash:        paddedHash,
				Key:         bundle.key,
				ContentType: bundle.contentType,
				URL:         "https://updates.outpost.tumbleweedlabs.com/api/assets/" + bundle.sha256Hex(),
			},
			Assets:   []updates.ManifestAsset{},
			Metadata: map[string]any{},
			Extra: updates.ManifestExtra{
				ExpoClient: updates.ExpoClientExtra{
					Extra: updates.ExpoClientInnerExtra{
						OutpostBuild: updates.OutpostBuildExtra{
							GitSHA:          testGitSHA1,
							Platform:        updates.PlatformIOS,
							PublishSequence: 1,
						},
					},
				},
			},
		}
		raw, err := json.Marshal(badManifest)
		if err != nil {
			t.Fatalf("marshal: %v", err)
		}
		inPadded := testPublishInput{
			platform:         "ios",
			runtimeVersion:   "fp-schema",
			updateID:         "550e8400-e29b-41d4-a716-446655440302",
			gitSHA:           testGitSHA1,
			publishSequence:  1,
			launchAsset:      bundle,
			overrideManifest: raw,
		}
		resp2, _, _ := doPublish(t, f, f.token, inPadded)
		_ = resp2.Body.Close()
		if resp2.StatusCode != http.StatusBadRequest {
			t.Fatalf("padded base64url hash status = %d, want 400", resp2.StatusCode)
		}
	})

	t.Run("rejects invalid UTF-8 manifest bytes", func(t *testing.T) {
		t.Parallel()
		f := newTestFixture(t)
		bundle := testAsset{key: "bundle", contentType: "application/javascript", fileExtension: ".hbc", data: []byte("utf8-test")}
		in := testPublishInput{
			platform:        "ios",
			runtimeVersion:  "fp-utf8",
			updateID:        "550e8400-e29b-41d4-a716-446655440303",
			gitSHA:          testGitSHA1,
			publishSequence: 1,
			launchAsset:     bundle,
		}
		_, _, validManifest, _ := buildPublishMultipart(t, f.server.URL, f.privateKey, in)
		// Replace a character inside a JSON string with an invalid UTF-8 byte sequence, then sign it.
		corrupted := bytes.Replace(validManifest, []byte(`"bundle"`), []byte("\"bund\xffle\""), 1)
		in.overrideManifest = corrupted
		resp, _, _ := doPublish(t, f, f.token, in)
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusBadRequest {
			t.Fatalf("invalid UTF-8 manifest status = %d, want 400", resp.StatusCode)
		}
	})

	t.Run("rejects invalid Idempotency-Key and short or uppercase gitSha", func(t *testing.T) {
		t.Parallel()
		f := newTestFixture(t)
		bundle := testAsset{key: "bundle", contentType: "application/javascript", fileExtension: ".hbc", data: []byte("idem-sha-test")}

		for _, badKey := range []string{"../escape", "bad key with space", strings.Repeat("k", 129)} {
			resp, _, _ := doPublish(t, f, f.token, testPublishInput{
				platform:        "ios",
				runtimeVersion:  "fp-idem-val",
				updateID:        "550e8400-e29b-41d4-a716-446655440304",
				gitSHA:          testGitSHA1,
				publishSequence: 1,
				launchAsset:     bundle,
				idempotencyKey:  badKey,
			})
			_ = resp.Body.Close()
			if resp.StatusCode != http.StatusBadRequest {
				t.Fatalf("bad idempotency key %q status = %d, want 400", badKey, resp.StatusCode)
			}
		}

		for _, badSHA := range []string{"abcdef1", strings.ToUpper(testGitSHA1)} {
			resp, _, _ := doPublish(t, f, f.token, testPublishInput{
				platform:        "ios",
				runtimeVersion:  "fp-sha-val",
				updateID:        "550e8400-e29b-41d4-a716-446655440305",
				gitSHA:          badSHA,
				publishSequence: 1,
				launchAsset:     bundle,
			})
			_ = resp.Body.Close()
			if resp.StatusCode != http.StatusBadRequest {
				t.Fatalf("bad gitSha %q status = %d, want 400", badSHA, resp.StatusCode)
			}
		}
	})

	t.Run("enforces https asset URLs by default", func(t *testing.T) {
		t.Parallel()
		f := newTestFixture(t, func(cfg *updates.ServerConfig) {
			cfg.AllowInsecureHTTPAssetURLs = false
		})
		bundle := testAsset{key: "bundle", contentType: "application/javascript", fileExtension: ".hbc", data: []byte("https-only")}

		// Plain http:// URL rejected by default.
		respHTTP, _, _ := doPublish(t, f, f.token, testPublishInput{
			platform:        "ios",
			runtimeVersion:  "fp-https",
			updateID:        "550e8400-e29b-41d4-a716-446655440306",
			gitSHA:          testGitSHA1,
			publishSequence: 1,
			launchAsset:     bundle,
		})
		_ = respHTTP.Body.Close()
		if respHTTP.StatusCode != http.StatusBadRequest {
			t.Fatalf("http asset URL status = %d, want 400", respHTTP.StatusCode)
		}

		// Absolute https:// URL accepted.
		body, ct, _, _ := buildPublishMultipart(t, "https://updates.outpost.tumbleweedlabs.com", f.privateKey, testPublishInput{
			platform:        "ios",
			runtimeVersion:  "fp-https",
			updateID:        "550e8400-e29b-41d4-a716-446655440307",
			gitSHA:          testGitSHA1,
			publishSequence: 1,
			launchAsset:     bundle,
		})
		req, err := http.NewRequest(http.MethodPost, f.server.URL+"/api/publish", body)
		if err != nil {
			t.Fatalf("new req: %v", err)
		}
		req.Header.Set("Content-Type", ct)
		req.Header.Set("Authorization", "Bearer "+f.token)
		respHTTPS, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatalf("do https publish: %v", err)
		}
		_ = respHTTPS.Body.Close()
		if respHTTPS.StatusCode != http.StatusOK {
			t.Fatalf("https asset URL status = %d, want 200", respHTTPS.StatusCode)
		}
	})
}

func TestServerConfigValidation(t *testing.T) {
	t.Parallel()
	store, err := newTempStore(t.TempDir())
	if err != nil {
		t.Fatalf("new temp store: %v", err)
	}
	_, validCertPEM := newTestCertAndKey(t)

	// Missing TempDir rejected.
	if _, err := updates.NewServer(updates.ServerConfig{
		Store:          store,
		CertificatePEM: validCertPEM,
		PublishToken:   "secret",
	}); err == nil {
		t.Fatalf("expected missing TempDir to fail NewServer")
	}

	// Expired cert rejected.
	_, expiredCertPEM := newTestCertAndKeyWithWindow(t, time.Now().Add(-2*time.Hour), time.Now().Add(-time.Hour))
	if _, err := updates.NewServer(updates.ServerConfig{
		Store:          store,
		CertificatePEM: expiredCertPEM,
		PublishToken:   "secret",
		TempDir:        t.TempDir(),
	}); err == nil {
		t.Fatalf("expected expired certificate to fail NewServer")
	}

	// Not-yet-valid cert rejected.
	_, futureCertPEM := newTestCertAndKeyWithWindow(t, time.Now().Add(time.Hour), time.Now().Add(2*time.Hour))
	if _, err := updates.NewServer(updates.ServerConfig{
		Store:          store,
		CertificatePEM: futureCertPEM,
		PublishToken:   "secret",
		TempDir:        t.TempDir(),
	}); err == nil {
		t.Fatalf("expected not-yet-valid certificate to fail NewServer")
	}
}

func TestConcurrentPublishManifestAndAssets(t *testing.T) {
	t.Parallel()
	f := newTestFixture(t)

	initialBundle := testAsset{
		key:           "launch-0",
		contentType:   "application/javascript",
		fileExtension: ".hbc",
		data:          []byte("initial-bundle"),
	}
	r0, _, _ := doPublish(t, f, f.token, testPublishInput{
		platform:        "ios",
		runtimeVersion:  "fp-race",
		updateID:        "550e8400-e29b-41d4-a716-446655440400",
		gitSHA:          testGitSHA1,
		publishSequence: 1,
		launchAsset:     initialBundle,
	})
	_ = r0.Body.Close()
	if r0.StatusCode != http.StatusOK {
		t.Fatalf("initial publish status = %d, want 200", r0.StatusCode)
	}

	var wg sync.WaitGroup
	errs := make(chan error, 32)

	for i := 0; i < 6; i++ {
		wg.Add(1)
		go func(n int) {
			defer wg.Done()
			asset := testAsset{
				key:           fmt.Sprintf("launch-%d", n+1),
				contentType:   "application/javascript",
				fileExtension: ".hbc",
				data:          []byte(fmt.Sprintf("bundle-version-%d", n+1)),
			}
			resp, _, _ := doPublish(t, f, f.token, testPublishInput{
				platform:        "ios",
				runtimeVersion:  "fp-race",
				updateID:        fmt.Sprintf("550e8400-e29b-41d4-a716-4466554404%02d", n+1),
				gitSHA:          fmt.Sprintf("%040x", n+1),
				publishSequence: int64(n + 2),
				launchAsset:     asset,
			})
			_ = resp.Body.Close()
			if resp.StatusCode != http.StatusOK && resp.StatusCode != http.StatusConflict {
				errs <- fmt.Errorf("concurrent publish %d unexpected status %d", n, resp.StatusCode)
			}
		}(i)
	}

	for i := 0; i < 10; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			req, err := http.NewRequest(http.MethodGet, f.server.URL+"/api/manifest", nil)
			if err != nil {
				errs <- err
				return
			}
			req.Header.Set("expo-protocol-version", "1")
			req.Header.Set("expo-platform", "ios")
			req.Header.Set("expo-runtime-version", "fp-race")
			resp, err := http.DefaultClient.Do(req)
			if err != nil {
				errs <- err
				return
			}
			_, _ = io.Copy(io.Discard, resp.Body)
			_ = resp.Body.Close()
			if resp.StatusCode != http.StatusOK {
				errs <- fmt.Errorf("concurrent manifest status = %d, want 200", resp.StatusCode)
			}

			aResp, err := http.Get(f.server.URL + "/api/assets/" + initialBundle.sha256Hex())
			if err != nil {
				errs <- err
				return
			}
			got, _ := io.ReadAll(aResp.Body)
			_ = aResp.Body.Close()
			if aResp.StatusCode != http.StatusOK || !bytes.Equal(got, initialBundle.data) {
				errs <- fmt.Errorf("concurrent asset fetch failed: status=%d", aResp.StatusCode)
			}
		}()
	}

	wg.Wait()
	close(errs)
	for err := range errs {
		t.Fatal(err)
	}
}
