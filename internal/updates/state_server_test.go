package updates_test

import (
	"bytes"
	"encoding/json"
	"io"
	"mime"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/updates"
)

func startFileStoreServer(t *testing.T, dataDir string, certPEM []byte, token string, clk *testClock) (*httptest.Server, *updates.FileStore) {
	t.Helper()
	store, err := updates.OpenFileStore(updates.FileStoreConfig{
		DataDir: dataDir,
		Now:     clk.Now,
	})
	if err != nil {
		t.Fatalf("OpenFileStore: %v", err)
	}
	srv, err := updates.NewServer(updates.ServerConfig{
		Store:                      store,
		CertificatePEM:             certPEM,
		PublishToken:               token,
		TempDir:                    store.StagingDir(),
		AllowInsecureHTTPAssetURLs: true,
		Now:                        clk.Now,
	})
	if err != nil {
		t.Fatalf("NewServer: %v", err)
	}
	ts := httptest.NewServer(srv)
	return ts, store
}

func doAuthedJSON(t *testing.T, method, url, token, idempKey, contentType, body string) *http.Response {
	t.Helper()
	var r io.Reader
	if body != "" {
		r = strings.NewReader(body)
	}
	req, err := http.NewRequest(method, url, r)
	if err != nil {
		t.Fatalf("new request %s %s: %v", method, url, err)
	}
	if token != "" {
		req.Header.Set("Authorization", "Bearer "+token)
	}
	if idempKey != "" {
		req.Header.Set("Idempotency-Key", idempKey)
	}
	if contentType != "" {
		req.Header.Set("Content-Type", contentType)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("do %s %s: %v", method, url, err)
	}
	return resp
}

func TestStateEndpointsRequireBearerAuth(t *testing.T) {
	t.Parallel()

	clk := newTestClock(time.Date(2026, 3, 1, 12, 0, 0, 0, time.UTC))
	_, certPEM := newTestCertAndKeyWithWindow(t, clk.Now().Add(-time.Hour), clk.Now().Add(48*time.Hour))
	ts, _ := startFileStoreServer(t, t.TempDir(), certPEM, "super-secret-token", clk)
	defer ts.Close()

	endpoints := []struct {
		method string
		path   string
		body   string
	}{
		{http.MethodGet, "/api/fingerprints", ""},
		{http.MethodGet, "/api/fingerprints/ios", ""},
		{http.MethodPut, "/api/fingerprints/ios", `{}`},
		{http.MethodGet, "/api/delivery-state", ""},
		{http.MethodGet, "/api/delivery-state/ios", ""},
		{http.MethodPut, "/api/delivery-state/ios", `{}`},
	}

	for _, ep := range endpoints {
		for _, tok := range []string{"", "wrong-token"} {
			resp := doAuthedJSON(t, ep.method, ts.URL+ep.path, tok, "", "application/json", ep.body)
			_ = resp.Body.Close()
			if resp.StatusCode != http.StatusUnauthorized {
				t.Fatalf("%s %s (token=%q) status = %d, want 401", ep.method, ep.path, tok, resp.StatusCode)
			}
			if got := resp.Header.Get("WWW-Authenticate"); got == "" {
				t.Fatalf("%s %s missing WWW-Authenticate header", ep.method, ep.path)
			}
		}
	}
}

func TestStateAndPublishEndToEndWithRestartDurability(t *testing.T) {
	t.Parallel()

	dataDir := t.TempDir()
	clk := newTestClock(time.Date(2026, 3, 1, 12, 0, 0, 0, time.UTC))
	priv, certPEM := newTestCertAndKeyWithWindow(t, clk.Now().Add(-time.Hour), clk.Now().Add(365*24*time.Hour))
	const token = "durable-token-123"

	ts1, _ := startFileStoreServer(t, dataDir, certPEM, token, clk)

	// Empty state maps return 200 `{}` and per-platform GET returns 404.
	resp := doAuthedJSON(t, http.MethodGet, ts1.URL+"/api/fingerprints", token, "", "", "")
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET /api/fingerprints status = %d", resp.StatusCode)
	}
	var fps map[updates.Platform]updates.FingerprintRecord
	if err := json.NewDecoder(resp.Body).Decode(&fps); err != nil {
		t.Fatalf("decode fingerprints: %v", err)
	}
	_ = resp.Body.Close()
	if len(fps) != 0 {
		t.Fatalf("expected empty fingerprints map, got %+v", fps)
	}

	resp = doAuthedJSON(t, http.MethodGet, ts1.URL+"/api/fingerprints/ios", token, "", "", "")
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("GET /api/fingerprints/ios when empty = %d, want 404", resp.StatusCode)
	}

	// 1. PUT /api/fingerprints/ios atomically commits fingerprint + delivery-state ("native").
	uploadedAt := "2026-03-01T11:30:00Z"
	putFPBody := `{"fingerprint":"fp-v1","buildNumber":35000002,"nativeGitSha":"` + testGitSHA1 + `","uploadedAt":"` + uploadedAt + `","nativeSequence":1}`
	resp = doAuthedJSON(t, http.MethodPut, ts1.URL+"/api/fingerprints/ios", token, "fp-key-1", "application/json", putFPBody)
	if resp.StatusCode != http.StatusOK {
		b, _ := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		t.Fatalf("PUT /api/fingerprints/ios status = %d: %s", resp.StatusCode, b)
	}
	var fpPutResp struct {
		Status         string                `json:"status"`
		Platform       updates.Platform      `json:"platform"`
		Fingerprint    string                `json:"fingerprint"`
		BuildNumber    int64                 `json:"buildNumber"`
		NativeGitSHA   string                `json:"nativeGitSha"`
		UploadedAt     time.Time             `json:"uploadedAt"`
		NativeSequence int64                 `json:"nativeSequence"`
		DeliveryState  updates.DeliveryState `json:"deliveryState"`
		Deduplicated   bool                  `json:"deduplicated"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&fpPutResp); err != nil {
		t.Fatalf("decode put fingerprint resp: %v", err)
	}
	_ = resp.Body.Close()
	if fpPutResp.Status != "updated" || fpPutResp.Platform != updates.PlatformIOS || fpPutResp.Deduplicated {
		t.Fatalf("unexpected put fingerprint resp: %+v", fpPutResp)
	}
	if fpPutResp.DeliveryState.LastDeliveredKind != updates.DeliveryKindNative ||
		fpPutResp.DeliveryState.LastDeliveredGitSHA != testGitSHA1 ||
		fpPutResp.DeliveryState.DeliverySequence != 1 {
		t.Fatalf("unexpected deliveryState in put fingerprint resp: %+v", fpPutResp.DeliveryState)
	}

	// Regressing build number returns 409.
	regBody := `{"fingerprint":"fp-v2","buildNumber":35000000,"nativeGitSha":"` + testGitSHA2 + `","nativeSequence":2}`
	resp = doAuthedJSON(t, http.MethodPut, ts1.URL+"/api/fingerprints/ios", token, "", "application/json", regBody)
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusConflict {
		t.Fatalf("regressing buildNumber status = %d, want 409", resp.StatusCode)
	}

	// 2. POST /api/publish (seq 2) atomically updates manifest, assets, and delivery-state ("ota").
	f1 := &testFixture{server: ts1, privateKey: priv, certPEM: certPEM, token: token}
	bundle1 := []byte("console.log('ota-seq-2');")
	in1 := testPublishInput{
		platform:        string(updates.PlatformIOS),
		runtimeVersion:  "fp-v1",
		updateID:        "11111111-1111-4111-8111-000000000002",
		gitSHA:          testGitSHA2,
		publishSequence: 2,
		idempotencyKey:  "pub-ios-2",
		launchAsset:     testAsset{key: "bundle", contentType: "application/javascript", data: bundle1},
	}
	pubResp, _, _ := doPublish(t, f1, token, in1)
	pubBody, _ := io.ReadAll(pubResp.Body)
	_ = pubResp.Body.Close()
	if pubResp.StatusCode != http.StatusOK {
		t.Fatalf("POST /api/publish seq 2 status = %d: %s", pubResp.StatusCode, pubBody)
	}

	// Verify delivery-state switched to "ota" at seq 2.
	resp = doAuthedJSON(t, http.MethodGet, ts1.URL+"/api/delivery-state/ios", token, "", "", "")
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET /api/delivery-state/ios status = %d", resp.StatusCode)
	}
	var ds updates.DeliveryState
	if err := json.NewDecoder(resp.Body).Decode(&ds); err != nil {
		t.Fatalf("decode delivery state: %v", err)
	}
	_ = resp.Body.Close()
	if ds.LastDeliveredKind != updates.DeliveryKindOTA || ds.LastDeliveredGitSHA != testGitSHA2 || ds.DeliverySequence != 2 || ds.UpdateID != in1.updateID {
		t.Fatalf("unexpected delivery state after OTA publish: %+v", ds)
	}

	// 3. Repeated forced OTA publish on the EXACT SAME gitSha with higher sequence (seq 3) succeeds!
	bundle2 := []byte("console.log('ota-seq-3-forced-same-sha');")
	in2 := testPublishInput{
		platform:        string(updates.PlatformIOS),
		runtimeVersion:  "fp-v1",
		updateID:        "11111111-1111-4111-8111-000000000003",
		gitSHA:          testGitSHA2,
		publishSequence: 3,
		launchAsset:     testAsset{key: "bundle", contentType: "application/javascript", data: bundle2},
	}
	pubResp2, signedManifest2, _ := doPublish(t, f1, token, in2)
	pubBody2, _ := io.ReadAll(pubResp2.Body)
	_ = pubResp2.Body.Close()
	if pubResp2.StatusCode != http.StatusOK {
		t.Fatalf("forced repeat publish seq 3 status = %d: %s", pubResp2.StatusCode, pubBody2)
	}

	// Shut down server #1 and start server #2 against the same dataDir (real restart).
	ts1.Close()
	ts2, _ := startFileStoreServer(t, dataDir, certPEM, token, clk)
	defer ts2.Close()

	// Verify manifest delivery works immediately after restart and returns seq 3's exact bytes.
	mReq, err := http.NewRequest(http.MethodGet, ts2.URL+"/api/manifest", nil)
	if err != nil {
		t.Fatalf("new manifest req: %v", err)
	}
	mReq.Header.Set("expo-protocol-version", "1")
	mReq.Header.Set("expo-platform", "ios")
	mReq.Header.Set("expo-runtime-version", "fp-v1")
	mReq.Header.Set("expo-expect-signature", `sig, keyid="main", alg="rsa-v1_5-sha256"`)
	mResp, err := http.DefaultClient.Do(mReq)
	if err != nil {
		t.Fatalf("GET /api/manifest after restart: %v", err)
	}
	defer mResp.Body.Close()
	if mResp.StatusCode != http.StatusOK {
		t.Fatalf("GET /api/manifest after restart status = %d", mResp.StatusCode)
	}
	mt, params, err := mime.ParseMediaType(mResp.Header.Get("Content-Type"))
	if err != nil || mt != "multipart/mixed" {
		t.Fatalf("unexpected manifest Content-Type %q: %v", mResp.Header.Get("Content-Type"), err)
	}
	mr := multipart.NewReader(mResp.Body, params["boundary"])
	part, err := mr.NextPart()
	if err != nil {
		t.Fatalf("read manifest part: %v", err)
	}
	gotManifestBytes, err := io.ReadAll(part)
	if err != nil {
		t.Fatalf("read manifest bytes: %v", err)
	}
	if !bytes.Equal(gotManifestBytes, signedManifest2) {
		t.Fatalf("manifest bytes changed across restart")
	}

	// Verify asset is servable after restart.
	assetResp, err := http.Get(ts2.URL + "/api/assets/" + in2.launchAsset.sha256Hex())
	if err != nil {
		t.Fatalf("GET asset after restart: %v", err)
	}
	gotAssetBytes, _ := io.ReadAll(assetResp.Body)
	_ = assetResp.Body.Close()
	if assetResp.StatusCode != http.StatusOK || !bytes.Equal(gotAssetBytes, bundle2) {
		t.Fatalf("asset after restart status=%d bytes=%q", assetResp.StatusCode, gotAssetBytes)
	}

	// Verify fingerprints & delivery-state persisted across restart.
	resp = doAuthedJSON(t, http.MethodGet, ts2.URL+"/api/fingerprints", token, "", "", "")
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET /api/fingerprints after restart status = %d", resp.StatusCode)
	}
	var fpsAfter map[updates.Platform]updates.FingerprintRecord
	if err := json.NewDecoder(resp.Body).Decode(&fpsAfter); err != nil {
		t.Fatalf("decode fingerprints after restart: %v", err)
	}
	_ = resp.Body.Close()
	if fpsAfter[updates.PlatformIOS].Fingerprint != "fp-v1" || fpsAfter[updates.PlatformIOS].BuildNumber != 35000002 {
		t.Fatalf("unexpected fingerprints after restart: %+v", fpsAfter)
	}

	resp = doAuthedJSON(t, http.MethodGet, ts2.URL+"/api/delivery-state", token, "", "", "")
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET /api/delivery-state after restart status = %d", resp.StatusCode)
	}
	var dsAfter map[updates.Platform]updates.DeliveryState
	if err := json.NewDecoder(resp.Body).Decode(&dsAfter); err != nil {
		t.Fatalf("decode delivery states after restart: %v", err)
	}
	_ = resp.Body.Close()
	if dsAfter[updates.PlatformIOS].DeliverySequence != 3 || dsAfter[updates.PlatformIOS].LastDeliveredKind != updates.DeliveryKindOTA {
		t.Fatalf("unexpected delivery state after restart: %+v", dsAfter)
	}

	// Idempotent fingerprint retry after restart returns 200 deduplicated=true!
	resp = doAuthedJSON(t, http.MethodPut, ts2.URL+"/api/fingerprints/ios", token, "fp-key-1", "application/json", putFPBody)
	if resp.StatusCode != http.StatusOK {
		b, _ := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		t.Fatalf("idempotent PUT /api/fingerprints/ios after restart = %d: %s", resp.StatusCode, b)
	}
	var dedupResp struct {
		Deduplicated bool `json:"deduplicated"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&dedupResp); err != nil {
		t.Fatalf("decode dedup resp: %v", err)
	}
	_ = resp.Body.Close()
	if !dedupResp.Deduplicated {
		t.Fatalf("expected deduplicated=true after restart")
	}

	// Stale PUT /api/delivery-state/ios (seq 3 <= 3) returns 409, while seq 4 returns 200.
	staleDS := `{"lastDeliveredGitSha":"` + testGitSHA1 + `","lastDeliveredKind":"native","deliverySequence":3}`
	resp = doAuthedJSON(t, http.MethodPut, ts2.URL+"/api/delivery-state/ios", token, "", "application/json", staleDS)
	_ = resp.Body.Close()
	if resp.StatusCode != http.StatusConflict {
		t.Fatalf("stale PUT /api/delivery-state/ios status = %d, want 409", resp.StatusCode)
	}

	okDS := `{"lastDeliveredGitSha":"` + testGitSHA1 + `","lastDeliveredKind":"native","deliverySequence":4}`
	resp = doAuthedJSON(t, http.MethodPut, ts2.URL+"/api/delivery-state/ios", token, "ds-key-4", "application/json", okDS)
	if resp.StatusCode != http.StatusOK {
		b, _ := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		t.Fatalf("PUT /api/delivery-state/ios seq 4 = %d: %s", resp.StatusCode, b)
	}
	_ = resp.Body.Close()
}

func TestStateEndpointsValidation(t *testing.T) {
	t.Parallel()

	clk := newTestClock(time.Date(2026, 3, 1, 12, 0, 0, 0, time.UTC))
	_, certPEM := newTestCertAndKeyWithWindow(t, clk.Now().Add(-time.Hour), clk.Now().Add(48*time.Hour))
	const token = "val-token"
	ts, _ := startFileStoreServer(t, t.TempDir(), certPEM, token, clk)
	defer ts.Close()

	cases := []struct {
		name        string
		method      string
		path        string
		contentType string
		idempKey    string
		body        string
		want        int
	}{
		{"invalid platform on fingerprint put", http.MethodPut, "/api/fingerprints/web", "application/json", "", `{}`, http.StatusBadRequest},
		{"unknown json field on fingerprint put", http.MethodPut, "/api/fingerprints/ios", "application/json", "", `{"fingerprint":"fp-1","buildNumber":1,"nativeGitSha":"` + testGitSHA1 + `","nativeSequence":1,"bogus":true}`, http.StatusBadRequest},
		{"trailing json token", http.MethodPut, "/api/fingerprints/ios", "application/json", "", `{"fingerprint":"fp-1","buildNumber":1,"nativeGitSha":"` + testGitSHA1 + `","nativeSequence":1}{}`, http.StatusBadRequest},
		{"body platform mismatch", http.MethodPut, "/api/fingerprints/ios", "application/json", "", `{"platform":"android","fingerprint":"fp-1","buildNumber":1,"nativeGitSha":"` + testGitSHA1 + `","nativeSequence":1}`, http.StatusBadRequest},
		{"bad uploadedAt timestamp", http.MethodPut, "/api/fingerprints/ios", "application/json", "", `{"fingerprint":"fp-1","buildNumber":1,"nativeGitSha":"` + testGitSHA1 + `","uploadedAt":"not-a-date","nativeSequence":1}`, http.StatusBadRequest},
		{"far future uploadedAt rejected", http.MethodPut, "/api/fingerprints/ios", "application/json", "", `{"fingerprint":"fp-1","buildNumber":1,"nativeGitSha":"` + testGitSHA1 + `","uploadedAt":"2026-03-01T12:16:00Z","nativeSequence":1}`, http.StatusBadRequest},
		{"non-positive buildNumber", http.MethodPut, "/api/fingerprints/ios", "application/json", "", `{"fingerprint":"fp-1","buildNumber":0,"nativeGitSha":"` + testGitSHA1 + `","nativeSequence":1}`, http.StatusBadRequest},
		{"non-positive nativeSequence", http.MethodPut, "/api/fingerprints/ios", "application/json", "", `{"fingerprint":"fp-1","buildNumber":1,"nativeGitSha":"` + testGitSHA1 + `","nativeSequence":0}`, http.StatusBadRequest},
		{"bad git sha", http.MethodPut, "/api/fingerprints/ios", "application/json", "", `{"fingerprint":"fp-1","buildNumber":1,"nativeGitSha":"short","nativeSequence":1}`, http.StatusBadRequest},
		{"bad idempotency key", http.MethodPut, "/api/fingerprints/ios", "application/json", "bad key with spaces!", `{"fingerprint":"fp-1","buildNumber":1,"nativeGitSha":"` + testGitSHA1 + `","nativeSequence":1}`, http.StatusBadRequest},
		{"wrong content type", http.MethodPut, "/api/fingerprints/ios", "text/plain", "", `{}`, http.StatusUnsupportedMediaType},
		{"method not allowed on collection", http.MethodPost, "/api/fingerprints", "application/json", "", `{}`, http.StatusMethodNotAllowed},
		{"invalid delivery kind", http.MethodPut, "/api/delivery-state/ios", "application/json", "", `{"lastDeliveredGitSha":"` + testGitSHA1 + `","lastDeliveredKind":"other","deliverySequence":1}`, http.StatusBadRequest},
		{"invalid updateId on delivery state", http.MethodPut, "/api/delivery-state/ios", "application/json", "", `{"lastDeliveredGitSha":"` + testGitSHA1 + `","lastDeliveredKind":"ota","deliverySequence":1,"updateId":"not-a-uuid"}`, http.StatusBadRequest},
		{"negative buildNumber on delivery state", http.MethodPut, "/api/delivery-state/ios", "application/json", "", `{"lastDeliveredGitSha":"` + testGitSHA1 + `","lastDeliveredKind":"native","deliverySequence":1,"buildNumber":-5}`, http.StatusBadRequest},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			resp := doAuthedJSON(t, tc.method, ts.URL+tc.path, token, tc.idempKey, tc.contentType, tc.body)
			_ = resp.Body.Close()
			if resp.StatusCode != tc.want {
				t.Fatalf("status = %d, want %d", resp.StatusCode, tc.want)
			}
		})
	}
}
