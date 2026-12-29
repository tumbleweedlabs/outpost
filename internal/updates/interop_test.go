package updates_test

import (
	"bytes"
	"crypto"
	"crypto/md5"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"io"
	"mime"
	"mime/multipart"
	"net/http"
	"net/textproto"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/updates"
)

var strictExpoSignatureHeaderRE = regexp.MustCompile(`^sig="([A-Za-z0-9+/]+={0,2})", keyid="main", alg="rsa-v1_5-sha256"$`)

type expoSDK58GoldenFixture struct {
	SchemaVersion                   int    `json:"schemaVersion"`
	ExpoSDKVersion                  string `json:"expoSdkVersion"`
	CertificatePEM                  string `json:"certificatePem"`
	KeyID                           string `json:"keyId"`
	Alg                             string `json:"alg"`
	ExpectSignatureHeader           string `json:"expectSignatureHeader"`
	ManifestJSON                    string `json:"manifestJson"`
	SignatureBase64                 string `json:"signatureBase64"`
	ExpoSignatureHeader             string `json:"expoSignatureHeader"`
	ExpectedManifestResponseHeaders struct {
		ExpoProtocolVersion    string `json:"expoProtocolVersion"`
		ExpoSfvVersion         string `json:"expoSfvVersion"`
		CacheControl           string `json:"cacheControl"`
		ContentTypePrefix      string `json:"contentTypePrefix"`
		PartContentDisposition string `json:"partContentDisposition"`
		PartContentType        string `json:"partContentType"`
	} `json:"expectedManifestResponseHeaders"`
	ExpectedNoUpdateResponse struct {
		Status                  int    `json:"status"`
		ExpoProtocolVersion     string `json:"expoProtocolVersion"`
		ForbidContentTypeHeader bool   `json:"forbidContentTypeHeader"`
		EmptyBody               bool   `json:"emptyBody"`
	} `json:"expectedNoUpdateResponse"`
	MalformedSfvSignatures []string `json:"malformedSfvSignatures"`
}

func loadExpoSDK58Golden(t *testing.T) expoSDK58GoldenFixture {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join("testdata", "expo_sdk58_golden.json"))
	if err != nil {
		t.Fatalf("read expo_sdk58_golden.json: %v", err)
	}
	var fx expoSDK58GoldenFixture
	if err := json.Unmarshal(raw, &fx); err != nil {
		t.Fatalf("parse expo_sdk58_golden.json: %v", err)
	}
	if fx.ExpoSDKVersion != "58" {
		t.Fatalf("unexpected expoSdkVersion %q, want 58", fx.ExpoSDKVersion)
	}
	return fx
}

// verifyExpoSDK58ManifestResponse verifies an HTTP GET /api/manifest response
// against Expo SDK 58's strict Protocol v1 + code-signing rules (mirroring
// expo-updates iOS CodeSigningConfiguration.swift / SignatureHeaderInfo.swift
// and Android CodeSigningConfiguration.kt / SignatureHeaderInfo.kt).
func verifyExpoSDK58ManifestResponse(
	t *testing.T,
	resp *http.Response,
	golden expoSDK58GoldenFixture,
	cert *x509.Certificate,
	pubKey *rsa.PublicKey,
) ([]byte, string) {
	t.Helper()
	if resp.StatusCode != http.StatusOK {
		body, _ := io.ReadAll(resp.Body)
		t.Fatalf("GET /api/manifest status = %d, want 200: %s", resp.StatusCode, string(body))
	}
	if got := resp.Header.Get("expo-protocol-version"); got != golden.ExpectedManifestResponseHeaders.ExpoProtocolVersion {
		t.Fatalf("expo-protocol-version = %q, want %q", got, golden.ExpectedManifestResponseHeaders.ExpoProtocolVersion)
	}
	if got := resp.Header.Get("expo-sfv-version"); got != golden.ExpectedManifestResponseHeaders.ExpoSfvVersion {
		t.Fatalf("expo-sfv-version = %q, want %q", got, golden.ExpectedManifestResponseHeaders.ExpoSfvVersion)
	}
	if got := resp.Header.Get("Cache-Control"); got != golden.ExpectedManifestResponseHeaders.CacheControl {
		t.Fatalf("Cache-Control = %q, want %q", got, golden.ExpectedManifestResponseHeaders.CacheControl)
	}

	mediaType, params, err := mime.ParseMediaType(resp.Header.Get("Content-Type"))
	if err != nil || !strings.HasPrefix(mediaType, golden.ExpectedManifestResponseHeaders.ContentTypePrefix) || params["boundary"] == "" {
		t.Fatalf("unexpected Content-Type %q (err=%v)", resp.Header.Get("Content-Type"), err)
	}

	mr := multipart.NewReader(resp.Body, params["boundary"])
	part, err := mr.NextPart()
	if err != nil {
		t.Fatalf("read manifest multipart part: %v", err)
	}
	if got := part.Header.Get("Content-Disposition"); got != golden.ExpectedManifestResponseHeaders.PartContentDisposition {
		t.Fatalf("part Content-Disposition = %q, want %q", got, golden.ExpectedManifestResponseHeaders.PartContentDisposition)
	}
	if got := part.Header.Get("Content-Type"); got != golden.ExpectedManifestResponseHeaders.PartContentType {
		t.Fatalf("part Content-Type = %q, want %q", got, golden.ExpectedManifestResponseHeaders.PartContentType)
	}
	sigHeader := part.Header.Get("expo-signature")
	if sigHeader == "" {
		t.Fatalf("manifest part missing expo-signature header")
	}

	manifestBytes, err := io.ReadAll(part)
	if err != nil {
		t.Fatalf("read manifest part bytes: %v", err)
	}
	if extraPart, err := mr.NextPart(); err != io.EOF {
		t.Fatalf("expected single manifest part, got extra part=%v err=%v", extraPart, err)
	}

	// Independently validate strict SFV String encoding (no :base64: byte sequence),
	// keyid, alg, and RSA-SHA256 without relying solely on updates.ParseSignatureHeader.
	sigMatch := strictExpoSignatureHeaderRE.FindStringSubmatch(sigHeader)
	if sigMatch == nil {
		t.Fatalf("expo-signature %q does not match strict SDK 58 SFV format", sigHeader)
	}
	if golden.KeyID != "main" || golden.Alg != "rsa-v1_5-sha256" {
		t.Fatalf("unexpected golden keyId=%q alg=%q", golden.KeyID, golden.Alg)
	}
	sigBytes, err := base64.StdEncoding.DecodeString(sigMatch[1])
	if err != nil {
		t.Fatalf("base64 decode expo-signature sig: %v", err)
	}
	if base64.StdEncoding.EncodeToString(sigBytes) != sigMatch[1] {
		t.Fatalf("expo-signature sig is not canonical base64: %q", sigMatch[1])
	}
	if cert.KeyUsage&x509.KeyUsageDigitalSignature == 0 {
		t.Fatalf("certificate missing digitalSignature key usage")
	}
	digest := sha256.Sum256(manifestBytes)
	if err := rsa.VerifyPKCS1v15(pubKey, crypto.SHA256, digest[:], sigBytes); err != nil {
		t.Fatalf("RSA-SHA256 signature verification failed: %v", err)
	}

	assertManifestMatchesGoldenSchema(t, manifestBytes, []byte(golden.ManifestJSON))

	return manifestBytes, sigHeader
}

func jsonTypeTag(v any) string {
	switch v.(type) {
	case nil:
		return "null"
	case bool:
		return "bool"
	case float64:
		return "number"
	case string:
		return "string"
	case []any:
		return "array"
	case map[string]any:
		return "object"
	default:
		return "unknown"
	}
}

func sortedMapKeys(m map[string]any) []string {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return keys
}

func assertJSONObjectSchemaMatches(t *testing.T, pathPrefix string, got, want map[string]any) {
	t.Helper()
	gotKeys := sortedMapKeys(got)
	wantKeys := sortedMapKeys(want)
	if strings.Join(gotKeys, ",") != strings.Join(wantKeys, ",") {
		t.Fatalf("%s keys = %v, want %v", pathPrefix, gotKeys, wantKeys)
	}
	for _, k := range wantKeys {
		gv := got[k]
		wv := want[k]
		gt := jsonTypeTag(gv)
		wt := jsonTypeTag(wv)
		if gt != wt {
			t.Fatalf("%s.%s JSON type = %s, want %s", pathPrefix, k, gt, wt)
		}
		switch wt {
		case "object":
			assertJSONObjectSchemaMatches(t, pathPrefix+"."+k, gv.(map[string]any), wv.(map[string]any))
		case "array":
			gArr := gv.([]any)
			wArr := wv.([]any)
			if len(wArr) > 0 {
				if wantElem, ok := wArr[0].(map[string]any); ok {
					for i, elem := range gArr {
						gotElem, ok := elem.(map[string]any)
						if !ok {
							t.Fatalf("%s.%s[%d] JSON type = %s, want object", pathPrefix, k, i, jsonTypeTag(elem))
						}
						assertJSONObjectSchemaMatches(t, pathPrefix+"."+k+"[]", gotElem, wantElem)
					}
				}
			}
		}
	}
}

func assertManifestMatchesGoldenSchema(t *testing.T, servedManifestBytes, goldenManifestBytes []byte) {
	t.Helper()
	var got, want map[string]any
	if err := json.Unmarshal(servedManifestBytes, &got); err != nil {
		t.Fatalf("unmarshal served manifest for schema check: %v", err)
	}
	if err := json.Unmarshal(goldenManifestBytes, &want); err != nil {
		t.Fatalf("unmarshal golden manifest for schema check: %v", err)
	}
	assertJSONObjectSchemaMatches(t, "manifest", got, want)
}

func assertExpoSDK58NoUpdateResponse(t *testing.T, resp *http.Response, golden expoSDK58GoldenFixture) {
	t.Helper()
	body, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatalf("read 204 body: %v", err)
	}
	if resp.StatusCode != golden.ExpectedNoUpdateResponse.Status {
		t.Fatalf("status = %d, want %d (body=%q)", resp.StatusCode, golden.ExpectedNoUpdateResponse.Status, string(body))
	}
	if got := resp.Header.Get("expo-protocol-version"); got != golden.ExpectedNoUpdateResponse.ExpoProtocolVersion {
		t.Fatalf("expo-protocol-version = %q, want %q", got, golden.ExpectedNoUpdateResponse.ExpoProtocolVersion)
	}
	if golden.ExpectedNoUpdateResponse.ForbidContentTypeHeader {
		if _, hasCT := resp.Header["Content-Type"]; hasCT {
			t.Fatalf("204 response must not include Content-Type header, got %q", resp.Header.Get("Content-Type"))
		}
	}
	if golden.ExpectedNoUpdateResponse.EmptyBody && len(body) != 0 {
		t.Fatalf("204 response body must be empty, got %d bytes", len(body))
	}
}

func runNodeBuiltinScript(t *testing.T, nodeBin string, scriptPath string, extraEnv []string, args ...string) ([]byte, error) {
	t.Helper()
	cmdArgs := append([]string{scriptPath}, args...)
	cmd := exec.CommandContext(t.Context(), nodeBin, cmdArgs...)
	cmd.Dir = filepath.Dir(scriptPath)
	// Explicitly run with a minimal environment and empty NODE_PATH from an
	// isolated directory so the scripts are proven to work without mobile/node_modules.
	env := []string{
		"PATH=" + os.Getenv("PATH"),
		"HOME=" + t.TempDir(),
		"NODE_PATH=",
	}
	env = append(env, extraEnv...)
	cmd.Env = env
	return cmd.CombinedOutput()
}

func copyFileToTempDir(t *testing.T, srcPath, dstDir string) string {
	t.Helper()
	raw, err := os.ReadFile(srcPath)
	if err != nil {
		t.Fatalf("read %s: %v", srcPath, err)
	}
	dstPath := filepath.Join(dstDir, filepath.Base(srcPath))
	if err := os.WriteFile(dstPath, raw, 0o600); err != nil {
		t.Fatalf("write %s: %v", dstPath, err)
	}
	return dstPath
}

func TestExpoSDK58GoldenFixture(t *testing.T) {
	t.Parallel()

	golden := loadExpoSDK58Golden(t)
	cert, pubKey, err := updates.ParseCodeSigningCertificatePEM([]byte(golden.CertificatePEM))
	if err != nil {
		t.Fatalf("ParseCodeSigningCertificatePEM(golden): %v", err)
	}
	if cert == nil || pubKey == nil {
		t.Fatalf("expected non-nil cert and pubKey")
	}

	expect, err := updates.ParseExpectSignature(golden.ExpectSignatureHeader)
	if err != nil {
		t.Fatalf("ParseExpectSignature(golden): %v", err)
	}
	if expect.KeyID != golden.KeyID || expect.Alg != golden.Alg {
		t.Fatalf("parsed expect signature = %+v, want keyid=%q alg=%q", expect, golden.KeyID, golden.Alg)
	}

	canonical, err := updates.VerifyManifestSignature(
		pubKey,
		golden.KeyID,
		golden.ExpoSignatureHeader,
		[]byte(golden.ManifestJSON),
	)
	if err != nil {
		t.Fatalf("VerifyManifestSignature(golden): %v", err)
	}
	if canonical != golden.ExpoSignatureHeader {
		t.Fatalf("canonical signature = %q, want %q", canonical, golden.ExpoSignatureHeader)
	}

	// Tampering a single byte of the signed manifest must fail verification.
	tampered := []byte(golden.ManifestJSON)
	tampered[len(tampered)-1] = ' '
	if _, err := updates.VerifyManifestSignature(pubKey, golden.KeyID, golden.ExpoSignatureHeader, tampered); err == nil {
		t.Fatalf("expected VerifyManifestSignature to reject tampered manifest bytes")
	}

	// Every malformed SFV vector (including :base64: byte sequences) must fail.
	for i, badSig := range golden.MalformedSfvSignatures {
		if _, err := updates.VerifyManifestSignature(pubKey, golden.KeyID, badSig, []byte(golden.ManifestJSON)); err == nil {
			t.Fatalf("malformedSfvSignatures[%d] (%q) unexpectedly verified", i, badSig)
		}
	}
}

func TestNodeGoExpoInterop(t *testing.T) {
	t.Parallel()

	nodeBin, err := exec.LookPath("node")
	if err != nil {
		t.Fatalf("node binary is required for Go<->Node interop test: %v", err)
	}

	// Copy ota-signer.mjs and updates-client.mjs into an isolated temp directory
	// so Node truly cannot resolve mobile/node_modules via upward directory lookup.
	isolatedScriptsDir := t.TempDir()
	srcUpdatesClient, err := filepath.Abs(filepath.Join("..", "..", "mobile", "scripts", "updates-client.mjs"))
	if err != nil {
		t.Fatalf("resolve updates-client.mjs: %v", err)
	}
	srcOtaSigner, err := filepath.Abs(filepath.Join("..", "..", "mobile", "scripts", "ota-signer.mjs"))
	if err != nil {
		t.Fatalf("resolve ota-signer.mjs: %v", err)
	}
	otaSignerScript := copyFileToTempDir(t, srcOtaSigner, isolatedScriptsDir)
	updatesClientScript := copyFileToTempDir(t, srcUpdatesClient, isolatedScriptsDir)

	golden := loadExpoSDK58Golden(t)
	clk := newTestClock(time.Date(2026, 3, 1, 12, 0, 0, 0, time.UTC))
	notAfterBase := clk.Now()
	if realNow := time.Now().UTC(); realNow.After(notAfterBase) {
		notAfterBase = realNow
	}
	privKey, certPEM := newTestCertAndKeyWithWindow(t, clk.Now().Add(-time.Hour), notAfterBase.Add(365*24*time.Hour))
	cert, pubKey, err := updates.ParseCodeSigningCertificatePEM(certPEM)
	if err != nil {
		t.Fatalf("ParseCodeSigningCertificatePEM: %v", err)
	}

	const publishToken = "interop-secret-publish-token"
	ts, _ := startFileStoreServer(t, t.TempDir(), certPEM, publishToken, clk)
	defer ts.Close()

	workDir := t.TempDir()
	privDER, err := x509.MarshalPKCS8PrivateKey(privKey)
	if err != nil {
		t.Fatalf("marshal private key: %v", err)
	}
	privKeyPath := filepath.Join(workDir, "private.pem")
	if err := os.WriteFile(privKeyPath, pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: privDER}), 0o600); err != nil {
		t.Fatalf("write private.pem: %v", err)
	}
	certPath := filepath.Join(workDir, "certificate.pem")
	if err := os.WriteFile(certPath, certPEM, 0o600); err != nil {
		t.Fatalf("write certificate.pem: %v", err)
	}

	// Build a realistic `expo export` directory containing launch bundle, PNG asset, and "use dom" assets.
	exportDir := filepath.Join(workDir, "dist")
	bundleBytes := []byte("console.log('outpost-node-go-expo-interop-bundle');\n")
	pngBytes := []byte{0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02, 0x03}
	domJsBytes := []byte("window.__outpostDomEditor = true;\n")
	domJsMD5 := md5Hex(domJsBytes)
	domHtmlBytes := []byte("<!doctype html><script src=\"./" + domJsMD5 + ".js\"></script>")
	domHtmlMD5 := md5Hex(domHtmlBytes)
	pngMD5 := md5Hex(pngBytes)

	writeFixtureFile(t, filepath.Join(exportDir, "_expo", "static", "js", "ios", "entry-abc123.hbc"), bundleBytes)
	writeFixtureFile(t, filepath.Join(exportDir, "assets", pngMD5), pngBytes)
	writeFixtureFile(t, filepath.Join(exportDir, "www.bundle", domJsMD5+".js"), domJsBytes)
	writeFixtureFile(t, filepath.Join(exportDir, "www.bundle", domHtmlMD5+".html"), domHtmlBytes)

	exportMetadata := map[string]any{
		"version": 0,
		"bundler": "metro",
		"fileMetadata": map[string]any{
			"ios": map[string]any{
				"bundle": "_expo/static/js/ios/entry-abc123.hbc",
				"assets": []map[string]string{
					{"path": "assets/" + pngMD5, "ext": "png"},
					{"path": "www.bundle/" + domJsMD5 + ".js", "ext": "js"},
					{"path": "www.bundle/" + domHtmlMD5 + ".html", "ext": "html"},
				},
			},
		},
	}
	metaBytes, err := json.Marshal(exportMetadata)
	if err != nil {
		t.Fatalf("marshal export metadata.json: %v", err)
	}
	writeFixtureFile(t, filepath.Join(exportDir, "metadata.json"), metaBytes)

	expoClientPath := filepath.Join(workDir, "expo-client.json")
	writeFixtureFile(t, expoClientPath, []byte(`{"name":"Outpost","slug":"outpost","version":"0.1.0","extra":{"outpostBuild":{"channel":"dogfood","dogfoodOtaEnabled":true}}}`))

	const (
		runtimeVersion = "fp-interop-ios-v1"
		updateID       = "33333333-3333-4333-8333-000000000003"
		createdAt      = "2026-03-01T12:00:00.000Z"
		uploadedAt     = "2026-03-01T11:45:00Z"
	)

	// 1. Before any OTA publish, GET /api/manifest returns HTTP 204 with expo-protocol-version: 1 and no Content-Type.
	noUpdateReq := newExpoManifestRequest(t, ts.URL, "ios", runtimeVersion, "", golden.ExpectSignatureHeader)
	noUpdateResp, err := http.DefaultClient.Do(noUpdateReq)
	if err != nil {
		t.Fatalf("GET /api/manifest (pre-publish): %v", err)
	}
	assertExpoSDK58NoUpdateResponse(t, noUpdateResp, golden)
	_ = noUpdateResp.Body.Close()

	clientEnv := []string{"OUTPOST_UPDATES_PUBLISH_TOKEN=" + publishToken}

	// 2. Register native fingerprint via Node updates-client.mjs and verify fingerprints + delivery-state round-trip.
	fpOut, err := runNodeBuiltinScript(
		t,
		nodeBin,
		updatesClientScript,
		clientEnv,
		"put-fingerprint",
		"--base-url", ts.URL,
		"--allow-insecure-http",
		"--platform", "ios",
		"--fingerprint", runtimeVersion,
		"--build-number", "40000002",
		"--native-git-sha", testGitSHA1,
		"--uploaded-at", uploadedAt,
		"--native-sequence", "1",
		"--idempotency-key", "interop-fp-ios-1",
	)
	if err != nil {
		t.Fatalf("updates-client put-fingerprint failed: %v\n%s", err, string(fpOut))
	}
	var fpPutResp struct {
		Status         string                `json:"status"`
		Fingerprint    string                `json:"fingerprint"`
		BuildNumber    int64                 `json:"buildNumber"`
		NativeGitSHA   string                `json:"nativeGitSha"`
		NativeSequence int64                 `json:"nativeSequence"`
		DeliveryState  updates.DeliveryState `json:"deliveryState"`
	}
	if err := json.Unmarshal(fpOut, &fpPutResp); err != nil {
		t.Fatalf("decode put-fingerprint output: %v\n%s", err, string(fpOut))
	}
	if fpPutResp.Status != "updated" || fpPutResp.Fingerprint != runtimeVersion || fpPutResp.BuildNumber != 40000002 || fpPutResp.NativeGitSHA != testGitSHA1 || fpPutResp.NativeSequence != 1 {
		t.Fatalf("unexpected put-fingerprint response: %+v", fpPutResp)
	}
	if fpPutResp.DeliveryState.LastDeliveredKind != updates.DeliveryKindNative {
		t.Fatalf("expected delivery kind native, got %+v", fpPutResp.DeliveryState)
	}

	fpsGetOut, err := runNodeBuiltinScript(
		t,
		nodeBin,
		updatesClientScript,
		clientEnv,
		"get-fingerprints",
		"--base-url", ts.URL,
		"--allow-insecure-http",
	)
	if err != nil {
		t.Fatalf("updates-client get-fingerprints failed: %v\n%s", err, string(fpsGetOut))
	}
	var fpsMap map[updates.Platform]updates.FingerprintRecord
	if err := json.Unmarshal(fpsGetOut, &fpsMap); err != nil {
		t.Fatalf("decode get-fingerprints output: %v\n%s", err, string(fpsGetOut))
	}
	if fpsMap[updates.PlatformIOS].Fingerprint != runtimeVersion || fpsMap[updates.PlatformIOS].NativeGitSHA != testGitSHA1 {
		t.Fatalf("unexpected get-fingerprints map: %+v", fpsMap)
	}

	// 3. Sign & publish OTA bundle via real Node built-ins-only client with Idempotency-Key.
	publishArgs := []string{
		"publish",
		"--base-url", ts.URL,
		"--allow-insecure-http",
		"--export-dir", exportDir,
		"--platform", "ios",
		"--runtime-version", runtimeVersion,
		"--git-sha", testGitSHA2,
		"--publish-sequence", "2",
		"--update-id", updateID,
		"--created-at", createdAt,
		"--private-key-file", privKeyPath,
		"--certificate-file", certPath,
		"--expo-client-file", expoClientPath,
		"--idempotency-key", "interop-pub-ios-2",
	}
	pubOut, err := runNodeBuiltinScript(t, nodeBin, updatesClientScript, clientEnv, publishArgs...)
	if err != nil {
		t.Fatalf("updates-client publish failed: %v\n%s", err, string(pubOut))
	}
	var pubResp struct {
		Status          string `json:"status"`
		UpdateID        string `json:"updateId"`
		PublishSequence int64  `json:"publishSequence"`
		Deduplicated    bool   `json:"deduplicated"`
	}
	if err := json.Unmarshal(pubOut, &pubResp); err != nil {
		t.Fatalf("decode publish output: %v\n%s", err, string(pubOut))
	}
	if pubResp.Status != "published" || pubResp.UpdateID != updateID || pubResp.PublishSequence != 2 || pubResp.Deduplicated {
		t.Fatalf("unexpected publish response: %+v", pubResp)
	}

	// Retrying the exact same Idempotency-Key deduplicates cleanly.
	pubRetryOut, err := runNodeBuiltinScript(t, nodeBin, updatesClientScript, clientEnv, publishArgs...)
	if err != nil {
		t.Fatalf("updates-client idempotent retry failed: %v\n%s", err, string(pubRetryOut))
	}
	var pubRetryResp struct {
		Status       string `json:"status"`
		Deduplicated bool   `json:"deduplicated"`
	}
	if err := json.Unmarshal(pubRetryOut, &pubRetryResp); err != nil {
		t.Fatalf("decode retry output: %v\n%s", err, string(pubRetryOut))
	}
	if !pubRetryResp.Deduplicated {
		t.Fatalf("expected deduplicated=true on Idempotency-Key retry, got %+v", pubRetryResp)
	}

	// Verify GET /api/delivery-state via Node client reflects the atomic OTA publish commit.
	dsOut, err := runNodeBuiltinScript(
		t,
		nodeBin,
		updatesClientScript,
		clientEnv,
		"get-delivery-state",
		"--base-url", ts.URL,
		"--allow-insecure-http",
		"--platform", "ios",
	)
	if err != nil {
		t.Fatalf("updates-client get-delivery-state failed: %v\n%s", err, string(dsOut))
	}
	var ds updates.DeliveryState
	if err := json.Unmarshal(dsOut, &ds); err != nil {
		t.Fatalf("decode delivery-state output: %v\n%s", err, string(dsOut))
	}
	if ds.LastDeliveredKind != updates.DeliveryKindOTA || ds.LastDeliveredGitSHA != testGitSHA2 || ds.UpdateID != updateID {
		t.Fatalf("unexpected delivery state after publish: %+v", ds)
	}

	// 4. Fetch GET /api/manifest with Expo SDK 58 expo-expect-signature and verify signature + assets end to end.
	mReq := newExpoManifestRequest(t, ts.URL, "ios", runtimeVersion, "", golden.ExpectSignatureHeader)
	mResp, err := http.DefaultClient.Do(mReq)
	if err != nil {
		t.Fatalf("GET /api/manifest (post-publish): %v", err)
	}
	manifestBytes, sigHeader := verifyExpoSDK58ManifestResponse(t, mResp, golden, cert, pubKey)
	_ = mResp.Body.Close()

	var manifest updates.Manifest
	if err := json.Unmarshal(manifestBytes, &manifest); err != nil {
		t.Fatalf("unmarshal delivered manifest: %v", err)
	}
	if manifest.ID != updateID || manifest.RuntimeVersion != runtimeVersion {
		t.Fatalf("unexpected manifest identity: id=%q runtimeVersion=%q", manifest.ID, manifest.RuntimeVersion)
	}
	ob := manifest.Extra.ExpoClient.Extra.OutpostBuild
	if ob.GitSHA != testGitSHA2 || ob.Platform != updates.PlatformIOS || ob.PublishSequence != 2 {
		t.Fatalf("unexpected outpostBuild in delivered manifest: %+v", ob)
	}
	if len(manifest.Assets) != 3 {
		t.Fatalf("expected 3 assets (png + dom js + dom html), got %d", len(manifest.Assets))
	}

	// Download and verify every asset URL referenced by the signed manifest.
	expectedBlobs := map[string][]byte{
		sha256Hex(bundleBytes):  bundleBytes,
		sha256Hex(pngBytes):     pngBytes,
		sha256Hex(domJsBytes):   domJsBytes,
		sha256Hex(domHtmlBytes): domHtmlBytes,
	}
	allAssets := append([]updates.ManifestAsset{manifest.LaunchAsset}, manifest.Assets...)
	for _, a := range allAssets {
		aResp, err := http.Get(a.URL)
		if err != nil {
			t.Fatalf("GET asset %s: %v", a.URL, err)
		}
		gotBytes, readErr := io.ReadAll(aResp.Body)
		_ = aResp.Body.Close()
		if readErr != nil {
			t.Fatalf("read asset %s: %v", a.URL, readErr)
		}
		if aResp.StatusCode != http.StatusOK {
			t.Fatalf("GET asset %s status = %d, want 200", a.URL, aResp.StatusCode)
		}
		if gotCC := aResp.Header.Get("Cache-Control"); gotCC != "public, max-age=31536000, immutable" {
			t.Fatalf("asset %s Cache-Control = %q", a.URL, gotCC)
		}
		if gotCT := aResp.Header.Get("Content-Type"); gotCT != a.ContentType {
			t.Fatalf("asset %s Content-Type = %q, want %q", a.URL, gotCT, a.ContentType)
		}
		sum := sha256.Sum256(gotBytes)
		gotB64URL := base64.RawURLEncoding.EncodeToString(sum[:])
		if gotB64URL != a.Hash {
			t.Fatalf("asset %s hash mismatch: got %q want %q", a.URL, gotB64URL, a.Hash)
		}
		if gotMD5 := md5Hex(gotBytes); gotMD5 != a.Key {
			t.Fatalf("asset %s key (MD5) mismatch: got %q want %q", a.URL, gotMD5, a.Key)
		}
		gotHex := hex.EncodeToString(sum[:])
		wantBytes, ok := expectedBlobs[gotHex]
		if !ok || !bytes.Equal(gotBytes, wantBytes) {
			t.Fatalf("asset %s content mismatch", a.URL)
		}
	}

	// 5. Client already on active update ID receives HTTP 204 + expo-protocol-version: 1 + no Content-Type.
	curReq := newExpoManifestRequest(t, ts.URL, "ios", runtimeVersion, updateID, golden.ExpectSignatureHeader)
	curResp, err := http.DefaultClient.Do(curReq)
	if err != nil {
		t.Fatalf("GET /api/manifest (already current): %v", err)
	}
	assertExpoSDK58NoUpdateResponse(t, curResp, golden)
	_ = curResp.Body.Close()

	// 6. Negative checks: tampered manifest bytes, malformed SFV (:base64:), and stale publish sequence.
	t.Run("tampered manifest bytes fail both SDK 58 verification and server POST /api/publish", func(t *testing.T) {
		tamperedDelivered := append([]byte(nil), manifestBytes...)
		tamperedDelivered[0] = ' '
		if _, err := updates.VerifyManifestSignature(pubKey, golden.KeyID, sigHeader, tamperedDelivered); err == nil {
			t.Fatalf("expected tampered delivered manifest to fail RSA verification")
		}

		// Sign a fresh manifest with real ota-signer.mjs, then flip 1 byte before POST /api/publish.
		signedDir := filepath.Join(workDir, "tamper-signed")
		signOut, err := runNodeBuiltinScript(
			t,
			nodeBin,
			otaSignerScript,
			nil,
			"sign",
			"--export-dir", exportDir,
			"--platform", "ios",
			"--runtime-version", runtimeVersion,
			"--base-url", ts.URL,
			"--allow-insecure-http",
			"--git-sha", testGitSHA2,
			"--publish-sequence", "3",
			"--update-id", "44444444-4444-4444-8444-000000000004",
			"--created-at", createdAt,
			"--private-key-file", privKeyPath,
			"--output-dir", signedDir,
		)
		if err != nil {
			t.Fatalf("ota-signer sign failed: %v\n%s", err, string(signOut))
		}
		signedMetaBytes, err := os.ReadFile(filepath.Join(signedDir, "publish-metadata.json"))
		if err != nil {
			t.Fatalf("read publish-metadata.json: %v", err)
		}
		signedManifestBytes, err := os.ReadFile(filepath.Join(signedDir, "manifest.json"))
		if err != nil {
			t.Fatalf("read manifest.json: %v", err)
		}
		// Tamper with a single character inside valid JSON spacing so signature fails.
		tamperedManifest := append(append([]byte(nil), signedManifestBytes...), ' ')

		resp := postRawPublish(t, ts.URL, publishToken, signedMetaBytes, tamperedManifest, expectedBlobs)
		body, _ := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusBadRequest || !strings.Contains(string(body), "invalid_signature") {
			t.Fatalf("tampered publish status=%d body=%s, want 400 invalid_signature", resp.StatusCode, string(body))
		}
	})

	t.Run("malformed SFV byte sequence (:base64:) is rejected on publish and manifest requests", func(t *testing.T) {
		parsedSig, err := updates.ParseSignatureHeader(sigHeader)
		if err != nil {
			t.Fatalf("ParseSignatureHeader: %v", err)
		}
		byteSeqSig := `sig=:` + parsedSig.SignatureB64 + `:, keyid="main", alg="rsa-v1_5-sha256"`

		badMeta, err := json.Marshal(updates.PublishMetadata{
			Platform:        updates.PlatformIOS,
			RuntimeVersion:  runtimeVersion,
			UpdateID:        updateID,
			GitSHA:          testGitSHA2,
			PublishSequence: 4,
			Signature:       byteSeqSig,
		})
		if err != nil {
			t.Fatalf("marshal bad metadata: %v", err)
		}
		resp := postRawPublish(t, ts.URL, publishToken, badMeta, manifestBytes, expectedBlobs)
		body, _ := io.ReadAll(resp.Body)
		_ = resp.Body.Close()
		if resp.StatusCode != http.StatusBadRequest || !strings.Contains(string(body), "invalid_signature") {
			t.Fatalf("byte-sequence SFV publish status=%d body=%s, want 400 invalid_signature", resp.StatusCode, string(body))
		}

		// Also verify GET /api/manifest rejects malformed SFV byte sequence in expo-expect-signature.
		badExpectReq := newExpoManifestRequest(t, ts.URL, "ios", runtimeVersion, "", `sig=:AQID:, keyid="main", alg="rsa-v1_5-sha256"`)
		badExpectResp, err := http.DefaultClient.Do(badExpectReq)
		if err != nil {
			t.Fatalf("GET /api/manifest with malformed expect header: %v", err)
		}
		badExpectBody, _ := io.ReadAll(badExpectResp.Body)
		_ = badExpectResp.Body.Close()
		if badExpectResp.StatusCode != http.StatusBadRequest || !strings.Contains(string(badExpectBody), "invalid_expect_signature") {
			t.Fatalf("malformed expo-expect-signature status=%d body=%s, want 400 invalid_expect_signature", badExpectResp.StatusCode, string(badExpectBody))
		}
	})

	t.Run("stale publishSequence via Node updates-client fails with 409 stale_sequence", func(t *testing.T) {
		staleOut, err := runNodeBuiltinScript(
			t,
			nodeBin,
			updatesClientScript,
			clientEnv,
			"publish",
			"--base-url", ts.URL,
			"--allow-insecure-http",
			"--export-dir", exportDir,
			"--platform", "ios",
			"--runtime-version", runtimeVersion,
			"--git-sha", testGitSHA2,
			"--publish-sequence", "1",
			"--update-id", "55555555-5555-4555-8555-000000000005",
			"--created-at", createdAt,
			"--private-key-file", privKeyPath,
			"--idempotency-key", "interop-pub-ios-stale-1",
		)
		if err == nil {
			t.Fatalf("expected stale publish to fail, got success: %s", string(staleOut))
		}
		if !strings.Contains(string(staleOut), "409") || !strings.Contains(string(staleOut), "stale_sequence") {
			t.Fatalf("expected 409 stale_sequence error, got: %s", string(staleOut))
		}
	})
}

func newExpoManifestRequest(t *testing.T, baseURL, platform, runtimeVersion, currentUpdateID, expectSig string) *http.Request {
	t.Helper()
	req, err := http.NewRequest(http.MethodGet, baseURL+"/api/manifest", nil)
	if err != nil {
		t.Fatalf("new manifest request: %v", err)
	}
	req.Header.Set("Accept", "multipart/mixed,application/expo+json,application/json")
	req.Header.Set("expo-protocol-version", "1")
	req.Header.Set("expo-platform", platform)
	req.Header.Set("expo-runtime-version", runtimeVersion)
	if currentUpdateID != "" {
		req.Header.Set("expo-current-update-id", currentUpdateID)
	}
	if expectSig != "" {
		req.Header.Set("expo-expect-signature", expectSig)
	}
	return req
}

func postRawPublish(t *testing.T, baseURL, token string, metaJSON, manifestBytes []byte, assets map[string][]byte) *http.Response {
	t.Helper()
	var body bytes.Buffer
	mw := multipart.NewWriter(&body)

	metaPart, err := mw.CreatePart(textproto.MIMEHeader{
		"Content-Disposition": {`form-data; name="metadata"`},
		"Content-Type":        {"application/json"},
	})
	if err != nil {
		t.Fatalf("create metadata part: %v", err)
	}
	if _, err := metaPart.Write(metaJSON); err != nil {
		t.Fatalf("write metadata part: %v", err)
	}

	manifestPart, err := mw.CreatePart(textproto.MIMEHeader{
		"Content-Disposition": {`form-data; name="manifest"`},
		"Content-Type":        {"application/json"},
	})
	if err != nil {
		t.Fatalf("create manifest part: %v", err)
	}
	if _, err := manifestPart.Write(manifestBytes); err != nil {
		t.Fatalf("write manifest part: %v", err)
	}

	for sha, data := range assets {
		assetPart, err := mw.CreatePart(textproto.MIMEHeader{
			"Content-Disposition": {`form-data; name="asset:` + sha + `"`},
			"Content-Type":        {"application/octet-stream"},
		})
		if err != nil {
			t.Fatalf("create asset part %s: %v", sha, err)
		}
		if _, err := assetPart.Write(data); err != nil {
			t.Fatalf("write asset part %s: %v", sha, err)
		}
	}
	if err := mw.Close(); err != nil {
		t.Fatalf("close multipart writer: %v", err)
	}

	req, err := http.NewRequest(http.MethodPost, baseURL+"/api/publish", &body)
	if err != nil {
		t.Fatalf("new publish request: %v", err)
	}
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Content-Type", mw.FormDataContentType())
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("POST /api/publish: %v", err)
	}
	return resp
}

func writeFixtureFile(t *testing.T, target string, content []byte) {
	t.Helper()
	if err := os.MkdirAll(filepath.Dir(target), 0o755); err != nil {
		t.Fatalf("mkdir %s: %v", filepath.Dir(target), err)
	}
	if err := os.WriteFile(target, content, 0o600); err != nil {
		t.Fatalf("write %s: %v", target, err)
	}
}

func sha256Hex(b []byte) string {
	sum := sha256.Sum256(b)
	return hex.EncodeToString(sum[:])
}

func md5Hex(b []byte) string {
	sum := md5.Sum(b) //nolint:gosec // Expo Updates protocol uses MD5 asset hashes
	return hex.EncodeToString(sum[:])
}
