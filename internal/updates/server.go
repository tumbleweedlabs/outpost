package updates

import (
	"bytes"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/subtle"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"mime"
	"mime/multipart"
	"net/http"
	"net/textproto"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"
)

const (
	// DefaultKeyID is the Expo code-signing key identifier required in expo-signature.
	DefaultKeyID = "main"
	// SignatureAlgorithm is the Expo Updates Protocol v1 RSA-SHA256 algorithm token.
	SignatureAlgorithm = "rsa-v1_5-sha256"

	// DefaultMaxRequestBodyBytes caps total POST /api/publish request size (100 MiB).
	DefaultMaxRequestBodyBytes int64 = 100 << 20
	// DefaultMaxAssetBytes caps any single uploaded asset (50 MiB).
	DefaultMaxAssetBytes int64 = 50 << 20
	// DefaultMaxManifestBytes caps raw manifest JSON bytes (1 MiB).
	DefaultMaxManifestBytes int64 = 1 << 20
	// DefaultMaxMetadataBytes caps the publish metadata JSON part (64 KiB).
	DefaultMaxMetadataBytes int64 = 64 << 10
	// DefaultMaxAssetsPerPublish caps unique assets per publish.
	DefaultMaxAssetsPerPublish = 500

	shortEndpointDeadline = 30 * time.Second
	bulkEndpointDeadline  = 10 * time.Minute
)

// ServerConfig configures the Expo Updates Protocol v1 HTTP server.
type ServerConfig struct {
	Store          Store
	CertificatePEM []byte
	KeyID          string
	PublishToken   string
	Logger         *slog.Logger
	// TempDir is the required directory for per-request publish staging.
	// Production deployments should place TempDir on the same filesystem as the
	// durable Store (for example, <dataDir>/staging) so scratch containers do
	// not depend on /tmp and durable stores can atomically rename staged assets.
	TempDir string
	// AllowInsecureHTTPAssetURLs permits http:// asset URLs in published
	// manifests for local httptest.Server and interop testing. Defaults to false
	// (requiring https://).
	AllowInsecureHTTPAssetURLs bool
	// Now returns the current UTC time for certificate validity checks.
	// Defaults to time.Now.
	Now                 func() time.Time
	MaxRequestBodyBytes int64
	MaxAssetBytes       int64
	MaxManifestBytes    int64
	MaxMetadataBytes    int64
	MaxAssetsPerPublish int
}

// Server serves the Expo Updates Protocol v1 HTTP endpoints.
type Server struct {
	store                      Store
	cert                       *x509.Certificate
	pubKey                     *rsa.PublicKey
	keyID                      string
	tokenHash                  [32]byte
	logger                     *slog.Logger
	tempDir                    string
	allowInsecureHTTPAssetURLs bool
	now                        func() time.Time
	maxRequestBodyBytes        int64
	maxAssetBytes              int64
	maxManifestBytes           int64
	maxMetadataBytes           int64
	maxAssetsPerPublish        int
}

// NewServer validates configuration and constructs an Expo Updates Protocol v1 Server.
func NewServer(cfg ServerConfig) (*Server, error) {
	if cfg.Store == nil {
		return nil, fmt.Errorf("updates: Store is required")
	}
	cert, pubKey, err := ParseCodeSigningCertificatePEM(cfg.CertificatePEM)
	if err != nil {
		return nil, err
	}
	nowFn := cfg.Now
	if nowFn == nil {
		nowFn = func() time.Time { return time.Now().UTC() }
	}
	if err := validateCertificateValidity(cert, nowFn()); err != nil {
		return nil, err
	}
	if strings.TrimSpace(cfg.PublishToken) == "" {
		return nil, fmt.Errorf("updates: PublishToken is required")
	}
	tempDir := strings.TrimSpace(cfg.TempDir)
	if tempDir == "" {
		return nil, fmt.Errorf("updates: TempDir is required")
	}
	if err := os.MkdirAll(tempDir, 0o700); err != nil {
		return nil, fmt.Errorf("updates: create TempDir: %w", err)
	}
	keyID := cfg.KeyID
	if keyID == "" {
		keyID = DefaultKeyID
	}
	logger := cfg.Logger
	if logger == nil {
		logger = slog.New(slog.NewTextHandler(io.Discard, nil))
	}

	maxReq := cfg.MaxRequestBodyBytes
	if maxReq <= 0 {
		maxReq = DefaultMaxRequestBodyBytes
	}
	maxAsset := cfg.MaxAssetBytes
	if maxAsset <= 0 {
		maxAsset = DefaultMaxAssetBytes
	}
	maxManifest := cfg.MaxManifestBytes
	if maxManifest <= 0 {
		maxManifest = DefaultMaxManifestBytes
	}
	maxMeta := cfg.MaxMetadataBytes
	if maxMeta <= 0 {
		maxMeta = DefaultMaxMetadataBytes
	}
	maxAssets := cfg.MaxAssetsPerPublish
	if maxAssets <= 0 {
		maxAssets = DefaultMaxAssetsPerPublish
	}

	return &Server{
		store:                      cfg.Store,
		cert:                       cert,
		pubKey:                     pubKey,
		keyID:                      keyID,
		tokenHash:                  sha256.Sum256([]byte(cfg.PublishToken)),
		logger:                     logger,
		tempDir:                    tempDir,
		allowInsecureHTTPAssetURLs: cfg.AllowInsecureHTTPAssetURLs,
		now:                        nowFn,
		maxRequestBodyBytes:        maxReq,
		maxAssetBytes:              maxAsset,
		maxManifestBytes:           maxManifest,
		maxMetadataBytes:           maxMeta,
		maxAssetsPerPublish:        maxAssets,
	}, nil
}

// ServeHTTP dispatches incoming requests directly without ServeMux path-cleaning redirects
// and applies per-endpoint read/write deadlines via http.ResponseController.
func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	rawPath := r.URL.EscapedPath()
	switch {
	case rawPath == "/healthz":
		applyEndpointDeadlines(w, shortEndpointDeadline, shortEndpointDeadline)
		s.handleHealthz(w, r)
	case rawPath == "/api/manifest":
		applyEndpointDeadlines(w, shortEndpointDeadline, shortEndpointDeadline)
		s.handleManifest(w, r)
	case rawPath == "/api/publish":
		applyEndpointDeadlines(w, bulkEndpointDeadline, bulkEndpointDeadline)
		s.handlePublish(w, r)
	case rawPath == "/api/fingerprints":
		applyEndpointDeadlines(w, shortEndpointDeadline, shortEndpointDeadline)
		s.handleFingerprintsCollection(w, r)
	case strings.HasPrefix(rawPath, "/api/fingerprints/"):
		applyEndpointDeadlines(w, shortEndpointDeadline, shortEndpointDeadline)
		s.handleFingerprintPlatform(w, r, strings.TrimPrefix(rawPath, "/api/fingerprints/"))
	case rawPath == "/api/delivery-state":
		applyEndpointDeadlines(w, shortEndpointDeadline, shortEndpointDeadline)
		s.handleDeliveryStatesCollection(w, r)
	case strings.HasPrefix(rawPath, "/api/delivery-state/"):
		applyEndpointDeadlines(w, shortEndpointDeadline, shortEndpointDeadline)
		s.handleDeliveryStatePlatform(w, r, strings.TrimPrefix(rawPath, "/api/delivery-state/"))
	case strings.HasPrefix(rawPath, "/api/assets/"):
		applyEndpointDeadlines(w, shortEndpointDeadline, bulkEndpointDeadline)
		s.handleAsset(w, r, strings.TrimPrefix(rawPath, "/api/assets/"))
	default:
		applyEndpointDeadlines(w, shortEndpointDeadline, shortEndpointDeadline)
		writeJSONError(w, http.StatusNotFound, "not_found", "endpoint not found")
	}
}

func applyEndpointDeadlines(w http.ResponseWriter, readTimeout, writeTimeout time.Duration) {
	rc := http.NewResponseController(w)
	now := time.Now()
	if readTimeout > 0 {
		_ = rc.SetReadDeadline(now.Add(readTimeout))
	}
	if writeTimeout > 0 {
		_ = rc.SetWriteDeadline(now.Add(writeTimeout))
	}
}

func (s *Server) handleAsset(w http.ResponseWriter, r *http.Request, digest string) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		w.Header().Set("Allow", "GET, HEAD")
		writeJSONError(w, http.StatusMethodNotAllowed, "method_not_allowed", "only GET and HEAD are supported")
		return
	}
	if !ValidSHA256Hex(digest) {
		writeJSONError(w, http.StatusBadRequest, "invalid_asset_digest", "asset digest must be a 64-character lowercase hex SHA-256")
		return
	}

	asset, err := s.store.GetAsset(r.Context(), digest)
	if err != nil {
		if errors.Is(err, ErrNotFound) {
			writeJSONError(w, http.StatusNotFound, "not_found", "asset not found")
			return
		}
		s.logger.Error("get asset failed", "sha256", digest, "err", err)
		writeJSONError(w, http.StatusInternalServerError, "internal_error", "failed to load asset")
		return
	}
	defer func() {
		if asset.Body != nil {
			_ = asset.Body.Close()
		}
	}()

	contentType := asset.ContentType
	if contentType == "" {
		contentType = "application/octet-stream"
	}
	w.Header().Set("Content-Type", contentType)
	w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	if asset.Size >= 0 {
		w.Header().Set("Content-Length", strconv.FormatInt(asset.Size, 10))
	}
	w.WriteHeader(http.StatusOK)
	if r.Method == http.MethodHead || asset.Body == nil {
		return
	}
	_, _ = io.Copy(w, asset.Body)
}

func (s *Server) handleManifest(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		w.Header().Set("Allow", "GET, HEAD")
		writeJSONError(w, http.StatusMethodNotAllowed, "method_not_allowed", "only GET and HEAD are supported")
		return
	}

	protoVer := strings.TrimSpace(r.Header.Get("expo-protocol-version"))
	if protoVer != "1" {
		writeJSONError(w, http.StatusBadRequest, "unsupported_protocol_version", "expo-protocol-version must be 1")
		return
	}

	platform := Platform(strings.TrimSpace(r.Header.Get("expo-platform")))
	if !platform.Valid() {
		writeJSONError(w, http.StatusBadRequest, "invalid_platform", "expo-platform must be ios or android")
		return
	}

	runtimeVersion := strings.TrimSpace(r.Header.Get("expo-runtime-version"))
	if !validRuntimeVersion(runtimeVersion) {
		writeJSONError(w, http.StatusBadRequest, "invalid_runtime_version", "expo-runtime-version is required and must be a safe identifier")
		return
	}

	currentID := strings.TrimSpace(r.Header.Get("expo-current-update-id"))
	if currentID != "" && !ValidUUID(currentID) {
		writeJSONError(w, http.StatusBadRequest, "invalid_current_update_id", "expo-current-update-id must be a valid UUID")
		return
	}

	// Validate expo-embedded-update-id when sent by Protocol v1 clients; active
	// update matching compares expo-current-update-id against the latest update.
	embeddedID := strings.TrimSpace(r.Header.Get("expo-embedded-update-id"))
	if embeddedID != "" && !ValidUUID(embeddedID) {
		writeJSONError(w, http.StatusBadRequest, "invalid_embedded_update_id", "expo-embedded-update-id must be a valid UUID")
		return
	}

	if expectRaw := strings.TrimSpace(r.Header.Get("expo-expect-signature")); expectRaw != "" {
		expect, err := ParseExpectSignature(expectRaw)
		if err != nil {
			writeJSONError(w, http.StatusBadRequest, "invalid_expect_signature", err.Error())
			return
		}
		if expect.Alg != SignatureAlgorithm {
			writeJSONError(w, http.StatusBadRequest, "unsupported_signature_algorithm", "only rsa-v1_5-sha256 is supported")
			return
		}
		if expect.KeyID != s.keyID {
			writeJSONError(w, http.StatusBadRequest, "unknown_key_id", "requested signing keyid is not configured")
			return
		}
	}

	active, err := s.store.GetActiveUpdate(r.Context(), platform, runtimeVersion)
	if err != nil {
		if errors.Is(err, ErrNotFound) {
			writeManifestNoContent(w)
			return
		}
		s.logger.Error("get active update failed", "platform", platform, "runtime_version", runtimeVersion, "err", err)
		writeJSONError(w, http.StatusInternalServerError, "internal_error", "failed to query active update")
		return
	}

	if currentID != "" && strings.EqualFold(currentID, active.UpdateID) {
		writeManifestNoContent(w)
		return
	}

	writeManifestMultipart(w, r.Method == http.MethodHead, active)
}

func writeManifestMultipart(w http.ResponseWriter, headOnly bool, active *StoredUpdate) {
	var buf bytes.Buffer
	mw := multipart.NewWriter(&buf)

	partHeader := textproto.MIMEHeader{
		"Content-Disposition": {`form-data; name="manifest"`},
		"Content-Type":        {"application/json"},
		"expo-signature":      {active.Signature},
	}
	pw, err := mw.CreatePart(partHeader)
	if err != nil {
		writeJSONError(w, http.StatusInternalServerError, "internal_error", "failed to assemble manifest response")
		return
	}
	if _, err := pw.Write(active.ManifestBytes); err != nil {
		writeJSONError(w, http.StatusInternalServerError, "internal_error", "failed to write manifest response")
		return
	}
	if err := mw.Close(); err != nil {
		writeJSONError(w, http.StatusInternalServerError, "internal_error", "failed to finalize manifest response")
		return
	}

	w.Header().Set("expo-protocol-version", "1")
	w.Header().Set("expo-sfv-version", "0")
	w.Header().Set("Cache-Control", "private, max-age=0")
	w.Header().Set("Content-Type", "multipart/mixed; boundary="+mw.Boundary())
	w.WriteHeader(http.StatusOK)
	if headOnly {
		return
	}
	_, _ = w.Write(buf.Bytes())
}

type stagedUploadAsset struct {
	sha256Hex     string
	base64URLHash string
	size          int64
	tempPath      string
}

type publishResponse struct {
	Status          string   `json:"status"`
	Platform        Platform `json:"platform"`
	RuntimeVersion  string   `json:"runtimeVersion"`
	UpdateID        string   `json:"updateId"`
	GitSHA          string   `json:"gitSha"`
	PublishSequence int64    `json:"publishSequence"`
	Deduplicated    bool     `json:"deduplicated,omitempty"`
}

func (s *Server) handlePublish(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodPost {
		w.Header().Set("Allow", http.MethodPost)
		writeJSONError(w, http.StatusMethodNotAllowed, "method_not_allowed", "only POST is supported")
		return
	}
	if !s.authorizeBearer(r) {
		w.Header().Set("WWW-Authenticate", `Bearer realm="outpost-updates"`)
		writeJSONError(w, http.StatusUnauthorized, "unauthorized", "invalid or missing bearer token")
		return
	}

	idempotencyKey := strings.TrimSpace(r.Header.Get("Idempotency-Key"))
	if idempotencyKey != "" && !ValidIdempotencyKey(idempotencyKey) {
		writeJSONError(w, http.StatusBadRequest, "invalid_idempotency_key", "Idempotency-Key must be 1-128 chars of [A-Za-z0-9._:-]")
		return
	}

	if err := validateCertificateValidity(s.cert, s.now()); err != nil {
		s.logger.Error("code-signing certificate invalid at publish time", "err", err)
		writeJSONError(w, http.StatusServiceUnavailable, "certificate_invalid", err.Error())
		return
	}

	mediaType, params, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if err != nil || mediaType != "multipart/form-data" || params["boundary"] == "" {
		writeJSONError(w, http.StatusUnsupportedMediaType, "unsupported_media_type", "Content-Type must be multipart/form-data with boundary")
		return
	}

	r.Body = http.MaxBytesReader(w, r.Body, s.maxRequestBodyBytes)
	mr := multipart.NewReader(r.Body, params["boundary"])

	reqTempDir, err := os.MkdirTemp(s.tempDir, "outpost-updates-publish-*")
	if err != nil {
		s.logger.Error("create publish temp dir failed", "err", err)
		writeJSONError(w, http.StatusInternalServerError, "internal_error", "failed to prepare publish staging")
		return
	}
	defer func() {
		_ = os.RemoveAll(reqTempDir)
	}()

	var (
		hasMeta     bool
		meta        PublishMetadata
		hasManifest bool
		rawManifest []byte
		manifestSig string
		uploaded    = make(map[string]stagedUploadAsset)
	)

	for {
		part, err := mr.NextPart()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			var maxErr *http.MaxBytesError
			if errors.As(err, &maxErr) {
				writeJSONError(w, http.StatusRequestEntityTooLarge, "payload_too_large", "request body exceeds maximum allowed size")
				return
			}
			writeJSONError(w, http.StatusBadRequest, "invalid_multipart", "failed to parse multipart publish payload")
			return
		}

		name := part.FormName()
		switch {
		case name == "metadata":
			if hasMeta {
				_ = part.Close()
				writeJSONError(w, http.StatusBadRequest, "duplicate_metadata", "duplicate metadata part")
				return
			}
			data, status, code, msg := readBoundedPart(part, s.maxMetadataBytes, "metadata")
			_ = part.Close()
			if status != 0 {
				writeJSONError(w, status, code, msg)
				return
			}
			dec := json.NewDecoder(bytes.NewReader(data))
			dec.DisallowUnknownFields()
			if err := dec.Decode(&meta); err != nil {
				writeJSONError(w, http.StatusBadRequest, "invalid_metadata", "failed to decode metadata JSON")
				return
			}
			if dec.More() {
				writeJSONError(w, http.StatusBadRequest, "invalid_metadata", "metadata JSON must contain a single object")
				return
			}
			hasMeta = true

		case name == "manifest":
			if hasManifest {
				_ = part.Close()
				writeJSONError(w, http.StatusBadRequest, "duplicate_manifest", "duplicate manifest part")
				return
			}
			manifestSig = strings.TrimSpace(part.Header.Get("expo-signature"))
			data, status, code, msg := readBoundedPart(part, s.maxManifestBytes, "manifest")
			_ = part.Close()
			if status != 0 {
				writeJSONError(w, status, code, msg)
				return
			}
			rawManifest = data
			hasManifest = true

		case strings.HasPrefix(name, "asset:"):
			shaHex := strings.TrimPrefix(name, "asset:")
			if !ValidSHA256Hex(shaHex) {
				_ = part.Close()
				writeJSONError(w, http.StatusBadRequest, "invalid_asset_digest", "asset part name must use 64-char lowercase hex sha256")
				return
			}
			if _, dup := uploaded[shaHex]; dup {
				_ = part.Close()
				writeJSONError(w, http.StatusBadRequest, "duplicate_asset", "duplicate uploaded asset "+shaHex)
				return
			}
			if len(uploaded) >= s.maxAssetsPerPublish {
				_ = part.Close()
				writeJSONError(w, http.StatusRequestEntityTooLarge, "too_many_assets", "publish exceeds maximum asset count")
				return
			}
			staged, status, code, msg := stageUploadedAsset(part, reqTempDir, shaHex, s.maxAssetBytes)
			_ = part.Close()
			if status != 0 {
				writeJSONError(w, status, code, msg)
				return
			}
			uploaded[shaHex] = staged

		default:
			_ = part.Close()
			writeJSONError(w, http.StatusBadRequest, "unknown_part", "unexpected multipart part "+name)
			return
		}
	}

	if !hasMeta {
		writeJSONError(w, http.StatusBadRequest, "missing_metadata", "metadata part is required")
		return
	}
	if !hasManifest || len(rawManifest) == 0 {
		writeJSONError(w, http.StatusBadRequest, "missing_manifest", "manifest part is required")
		return
	}
	if err := validatePublishMetadata(meta); err != nil {
		writeJSONError(w, http.StatusBadRequest, "invalid_metadata", err.Error())
		return
	}
	if manifestSig != "" && manifestSig != meta.Signature {
		writeJSONError(w, http.StatusBadRequest, "signature_mismatch", "manifest part expo-signature header conflicts with metadata.signature")
		return
	}

	canonicalSig, err := VerifyManifestSignature(s.pubKey, s.keyID, meta.Signature, rawManifest)
	if err != nil {
		writeJSONError(w, http.StatusBadRequest, "invalid_signature", err.Error())
		return
	}

	requiredAssets, err := validateManifestAndExtractAssets(rawManifest, meta, s.allowInsecureHTTPAssetURLs)
	if err != nil {
		writeJSONError(w, http.StatusBadRequest, "invalid_manifest", err.Error())
		return
	}

	if len(uploaded) != len(requiredAssets) {
		for sha := range uploaded {
			if _, needed := requiredAssets[sha]; !needed {
				writeJSONError(w, http.StatusBadRequest, "unexpected_asset", "uploaded asset not referenced by manifest: "+sha)
				return
			}
		}
		writeJSONError(w, http.StatusBadRequest, "missing_asset", "one or more manifest-referenced assets were not uploaded")
		return
	}

	shas := make([]string, 0, len(requiredAssets))
	for sha := range requiredAssets {
		shas = append(shas, sha)
	}
	sort.Strings(shas)

	publishAssets := make([]PublishAsset, 0, len(shas))
	for _, sha := range shas {
		reqAsset := requiredAssets[sha]
		up, ok := uploaded[sha]
		if !ok {
			writeJSONError(w, http.StatusBadRequest, "missing_asset", "missing uploaded asset: "+sha)
			return
		}
		if up.base64URLHash != reqAsset.base64URLHash {
			writeJSONError(w, http.StatusBadRequest, "asset_hash_mismatch", "uploaded asset Base64URL hash mismatch for "+sha)
			return
		}
		tempPath := up.tempPath
		publishAssets = append(publishAssets, PublishAsset{
			SHA256:        sha,
			Base64URLHash: up.base64URLHash,
			ContentType:   reqAsset.contentType,
			Size:          up.size,
			StagedPath:    tempPath,
			Open: func() (io.ReadCloser, error) {
				return os.Open(tempPath)
			},
		})
	}

	res, err := s.store.PublishUpdate(r.Context(), PublishRequest{
		Platform:        meta.Platform,
		RuntimeVersion:  meta.RuntimeVersion,
		UpdateID:        meta.UpdateID,
		GitSHA:          meta.GitSHA,
		PublishSequence: meta.PublishSequence,
		IdempotencyKey:  idempotencyKey,
		Signature:       canonicalSig,
		ManifestBytes:   rawManifest,
		Assets:          publishAssets,
	})
	if err != nil {
		switch {
		case errors.Is(err, ErrStaleSequence):
			writeJSONError(w, http.StatusConflict, "stale_sequence", err.Error())
		case errors.Is(err, ErrIdempotencyConflict):
			writeJSONError(w, http.StatusConflict, "idempotency_conflict", err.Error())
		default:
			s.logger.Error("publish store commit failed", "platform", meta.Platform, "update_id", meta.UpdateID, "err", err)
			writeJSONError(w, http.StatusInternalServerError, "internal_error", "failed to store published update")
		}
		return
	}

	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusOK)
	_ = json.NewEncoder(w).Encode(publishResponse{
		Status:          "published",
		Platform:        res.Update.Platform,
		RuntimeVersion:  res.Update.RuntimeVersion,
		UpdateID:        res.Update.UpdateID,
		GitSHA:          res.Update.GitSHA,
		PublishSequence: res.Update.PublishSequence,
		Deduplicated:    res.Deduplicated,
	})
}

func readBoundedPart(r io.Reader, limit int64, label string) ([]byte, int, string, string) {
	data, err := io.ReadAll(io.LimitReader(r, limit+1))
	if err != nil {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			return nil, http.StatusRequestEntityTooLarge, "payload_too_large", "request body exceeds maximum allowed size"
		}
		return nil, http.StatusBadRequest, "read_error", "failed to read " + label + " part"
	}
	if int64(len(data)) > limit {
		return nil, http.StatusRequestEntityTooLarge, "part_too_large", label + " part exceeds maximum allowed size"
	}
	return data, 0, "", ""
}

func stageUploadedAsset(r io.Reader, dir, expectedHex string, maxAssetBytes int64) (stagedUploadAsset, int, string, string) {
	tempPath := filepath.Join(dir, expectedHex)
	f, err := os.OpenFile(tempPath, os.O_CREATE|os.O_WRONLY|os.O_EXCL, 0o600)
	if err != nil {
		return stagedUploadAsset{}, http.StatusInternalServerError, "internal_error", "failed to create staged asset file"
	}

	hasher := sha256.New()
	n, copyErr := io.Copy(io.MultiWriter(f, hasher), io.LimitReader(r, maxAssetBytes+1))
	closeErr := f.Close()
	if copyErr != nil {
		_ = os.Remove(tempPath)
		var maxErr *http.MaxBytesError
		if errors.As(copyErr, &maxErr) {
			return stagedUploadAsset{}, http.StatusRequestEntityTooLarge, "payload_too_large", "request body exceeds maximum allowed size"
		}
		return stagedUploadAsset{}, http.StatusBadRequest, "read_error", "failed to read asset " + expectedHex
	}
	if closeErr != nil {
		_ = os.Remove(tempPath)
		return stagedUploadAsset{}, http.StatusInternalServerError, "internal_error", "failed to flush staged asset"
	}
	if n > maxAssetBytes {
		_ = os.Remove(tempPath)
		return stagedUploadAsset{}, http.StatusRequestEntityTooLarge, "asset_too_large", "asset exceeds maximum allowed size"
	}

	sum := hasher.Sum(nil)
	actualHex := hex.EncodeToString(sum)
	if actualHex != expectedHex {
		_ = os.Remove(tempPath)
		return stagedUploadAsset{}, http.StatusBadRequest, "asset_digest_mismatch", fmt.Sprintf("asset %s actual sha256 %s does not match", expectedHex, actualHex)
	}

	return stagedUploadAsset{
		sha256Hex:     actualHex,
		base64URLHash: base64.RawURLEncoding.EncodeToString(sum),
		size:          n,
		tempPath:      tempPath,
	}, 0, "", ""
}

func writeManifestNoContent(w http.ResponseWriter) {
	w.Header().Set("expo-protocol-version", "1")
	w.Header().Set("Cache-Control", "private, max-age=0")
	w.Header().Del("Content-Type")
	w.WriteHeader(http.StatusNoContent)
}

func validRuntimeVersion(v string) bool {
	if v == "" || len(v) > 256 {
		return false
	}
	if strings.Contains(v, "..") {
		return false
	}
	for i := 0; i < len(v); i++ {
		c := v[i]
		if c < 0x21 || c > 0x7e || c == '/' || c == '\\' {
			return false
		}
	}
	return true
}

func (s *Server) handleHealthz(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		w.Header().Set("Allow", "GET, HEAD")
		writeJSONError(w, http.StatusMethodNotAllowed, "method_not_allowed", "only GET and HEAD are supported")
		return
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusOK)
	if r.Method == http.MethodHead {
		return
	}
	_, _ = w.Write([]byte(`{"status":"ok"}`))
}

func (s *Server) authorizeBearer(r *http.Request) bool {
	auth := r.Header.Get("Authorization")
	const prefix = "Bearer "
	if len(auth) <= len(prefix) || !strings.EqualFold(auth[:len(prefix)], prefix) {
		return false
	}
	token := auth[len(prefix):]
	if token == "" {
		return false
	}
	sum := sha256.Sum256([]byte(token))
	return subtle.ConstantTimeCompare(sum[:], s.tokenHash[:]) == 1
}

type errorBody struct {
	Error   string `json:"error"`
	Message string `json:"message"`
}

func writeJSONError(w http.ResponseWriter, status int, code, msg string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(errorBody{Error: code, Message: msg})
}

func (s *Server) requireBearer(w http.ResponseWriter, r *http.Request) bool {
	if s.authorizeBearer(r) {
		return true
	}
	w.Header().Set("WWW-Authenticate", `Bearer realm="outpost-updates"`)
	writeJSONError(w, http.StatusUnauthorized, "unauthorized", "invalid or missing bearer token")
	return false
}

func decodeStrictJSONBody(w http.ResponseWriter, r *http.Request, maxBytes int64, dst any) bool {
	if ct := strings.TrimSpace(r.Header.Get("Content-Type")); ct != "" {
		mt, _, err := mime.ParseMediaType(ct)
		if err != nil || mt != "application/json" {
			writeJSONError(w, http.StatusUnsupportedMediaType, "unsupported_media_type", "Content-Type must be application/json")
			return false
		}
	}
	r.Body = http.MaxBytesReader(w, r.Body, maxBytes)
	dec := json.NewDecoder(r.Body)
	dec.DisallowUnknownFields()
	if err := dec.Decode(dst); err != nil {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			writeJSONError(w, http.StatusRequestEntityTooLarge, "payload_too_large", "request body exceeds maximum allowed size")
			return false
		}
		writeJSONError(w, http.StatusBadRequest, "invalid_json", "failed to decode request JSON")
		return false
	}
	var trailing any
	if err := dec.Decode(&trailing); err != io.EOF {
		writeJSONError(w, http.StatusBadRequest, "invalid_json", "request body must contain a single JSON object")
		return false
	}
	return true
}

func (s *Server) handleFingerprintsCollection(w http.ResponseWriter, r *http.Request) {
	if !s.requireBearer(w, r) {
		return
	}
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		w.Header().Set("Allow", "GET, HEAD")
		writeJSONError(w, http.StatusMethodNotAllowed, "method_not_allowed", "only GET and HEAD are supported")
		return
	}
	fps, err := s.store.GetFingerprints(r.Context())
	if err != nil {
		s.logger.Error("get fingerprints failed", "err", err)
		writeJSONError(w, http.StatusInternalServerError, "internal_error", "failed to load fingerprints")
		return
	}
	if fps == nil {
		fps = make(map[Platform]FingerprintRecord)
	}
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(http.StatusOK)
	if r.Method == http.MethodHead {
		return
	}
	_ = json.NewEncoder(w).Encode(fps)
}

type putFingerprintPayload struct {
	Platform       Platform `json:"platform,omitempty"`
	Fingerprint    string   `json:"fingerprint"`
	BuildNumber    int64    `json:"buildNumber"`
	NativeGitSHA   string   `json:"nativeGitSha"`
	UploadedAt     string   `json:"uploadedAt,omitempty"`
	NativeSequence int64    `json:"nativeSequence"`
}

type putFingerprintResponse struct {
	Status         string        `json:"status"`
	Platform       Platform      `json:"platform"`
	Fingerprint    string        `json:"fingerprint"`
	BuildNumber    int64         `json:"buildNumber"`
	NativeGitSHA   string        `json:"nativeGitSha"`
	UploadedAt     time.Time     `json:"uploadedAt"`
	NativeSequence int64         `json:"nativeSequence"`
	DeliveryState  DeliveryState `json:"deliveryState"`
	Deduplicated   bool          `json:"deduplicated,omitempty"`
}

func (s *Server) handleFingerprintPlatform(w http.ResponseWriter, r *http.Request, rawPlatform string) {
	if !s.requireBearer(w, r) {
		return
	}
	platform := Platform(rawPlatform)
	if !platform.Valid() {
		writeJSONError(w, http.StatusBadRequest, "invalid_platform", "platform must be ios or android")
		return
	}

	switch r.Method {
	case http.MethodGet, http.MethodHead:
		rec, err := s.store.GetFingerprint(r.Context(), platform)
		if err != nil {
			if errors.Is(err, ErrNotFound) {
				writeJSONError(w, http.StatusNotFound, "not_found", "fingerprint not found for platform")
				return
			}
			s.logger.Error("get fingerprint failed", "platform", platform, "err", err)
			writeJSONError(w, http.StatusInternalServerError, "internal_error", "failed to load fingerprint")
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		w.WriteHeader(http.StatusOK)
		if r.Method == http.MethodHead {
			return
		}
		_ = json.NewEncoder(w).Encode(rec)

	case http.MethodPut:
		idempotencyKey := strings.TrimSpace(r.Header.Get("Idempotency-Key"))
		if idempotencyKey != "" && !ValidIdempotencyKey(idempotencyKey) {
			writeJSONError(w, http.StatusBadRequest, "invalid_idempotency_key", "Idempotency-Key must be 1-128 chars of [A-Za-z0-9._:-]")
			return
		}

		var body putFingerprintPayload
		if !decodeStrictJSONBody(w, r, s.maxMetadataBytes, &body) {
			return
		}
		if body.Platform != "" && body.Platform != platform {
			writeJSONError(w, http.StatusBadRequest, "platform_mismatch", "body platform does not match URL path platform")
			return
		}
		if !validRuntimeVersion(body.Fingerprint) {
			writeJSONError(w, http.StatusBadRequest, "invalid_fingerprint", "fingerprint is required and must be a safe identifier")
			return
		}
		if body.BuildNumber <= 0 {
			writeJSONError(w, http.StatusBadRequest, "invalid_build_number", "buildNumber must be > 0")
			return
		}
		if !ValidGitSHA(body.NativeGitSHA) {
			writeJSONError(w, http.StatusBadRequest, "invalid_git_sha", "nativeGitSha must be a 40- or 64-char lowercase hex commit SHA")
			return
		}
		if body.NativeSequence <= 0 {
			writeJSONError(w, http.StatusBadRequest, "invalid_sequence", "nativeSequence must be > 0")
			return
		}

		var uploadedAtPtr *time.Time
		rawUploadedAt := strings.TrimSpace(body.UploadedAt)
		if rawUploadedAt != "" {
			parsed, err := time.Parse(time.RFC3339Nano, rawUploadedAt)
			if err != nil {
				writeJSONError(w, http.StatusBadRequest, "invalid_uploaded_at", "uploadedAt must be RFC3339/ISO-8601")
				return
			}
			utc := parsed.UTC()
			if utc.After(s.now().UTC().Add(MaxFutureUploadedAtSkew)) {
				writeJSONError(w, http.StatusBadRequest, "invalid_uploaded_at", "uploadedAt cannot be more than 15 minutes in the future")
				return
			}
			uploadedAtPtr = &utc
		}

		res, err := s.store.PutFingerprint(r.Context(), PutFingerprintRequest{
			Platform:       platform,
			Fingerprint:    body.Fingerprint,
			BuildNumber:    body.BuildNumber,
			NativeGitSHA:   body.NativeGitSHA,
			UploadedAt:     uploadedAtPtr,
			RawUploadedAt:  rawUploadedAt,
			NativeSequence: body.NativeSequence,
			IdempotencyKey: idempotencyKey,
		})
		if err != nil {
			switch {
			case errors.Is(err, ErrStaleSequence):
				writeJSONError(w, http.StatusConflict, "stale_sequence", err.Error())
			case errors.Is(err, ErrRegressingBuildNumber):
				writeJSONError(w, http.StatusConflict, "regressing_build_number", err.Error())
			case errors.Is(err, ErrIdempotencyConflict):
				writeJSONError(w, http.StatusConflict, "idempotency_conflict", err.Error())
			default:
				s.logger.Error("put fingerprint failed", "platform", platform, "err", err)
				writeJSONError(w, http.StatusInternalServerError, "internal_error", "failed to persist fingerprint")
			}
			return
		}

		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		w.WriteHeader(http.StatusOK)
		_ = json.NewEncoder(w).Encode(putFingerprintResponse{
			Status:         "updated",
			Platform:       res.Fingerprint.Platform,
			Fingerprint:    res.Fingerprint.Fingerprint,
			BuildNumber:    res.Fingerprint.BuildNumber,
			NativeGitSHA:   res.Fingerprint.NativeGitSHA,
			UploadedAt:     res.Fingerprint.UploadedAt,
			NativeSequence: res.Fingerprint.NativeSequence,
			DeliveryState:  res.DeliveryState,
			Deduplicated:   res.Deduplicated,
		})

	default:
		w.Header().Set("Allow", "GET, HEAD, PUT")
		writeJSONError(w, http.StatusMethodNotAllowed, "method_not_allowed", "only GET, HEAD, and PUT are supported")
	}
}

func (s *Server) handleDeliveryStatesCollection(w http.ResponseWriter, r *http.Request) {
	if !s.requireBearer(w, r) {
		return
	}
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		w.Header().Set("Allow", "GET, HEAD")
		writeJSONError(w, http.StatusMethodNotAllowed, "method_not_allowed", "only GET and HEAD are supported")
		return
	}
	states, err := s.store.GetDeliveryStates(r.Context())
	if err != nil {
		s.logger.Error("get delivery states failed", "err", err)
		writeJSONError(w, http.StatusInternalServerError, "internal_error", "failed to load delivery states")
		return
	}
	if states == nil {
		states = make(map[Platform]DeliveryState)
	}
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(http.StatusOK)
	if r.Method == http.MethodHead {
		return
	}
	_ = json.NewEncoder(w).Encode(states)
}

type putDeliveryStatePayload struct {
	Platform            Platform     `json:"platform,omitempty"`
	LastDeliveredGitSHA string       `json:"lastDeliveredGitSha"`
	LastDeliveredKind   DeliveryKind `json:"lastDeliveredKind"`
	DeliverySequence    int64        `json:"deliverySequence"`
	RuntimeVersion      string       `json:"runtimeVersion,omitempty"`
	UpdateID            string       `json:"updateId,omitempty"`
	BuildNumber         int64        `json:"buildNumber,omitempty"`
	UpdatedAt           string       `json:"updatedAt,omitempty"`
}

type putDeliveryStateResponse struct {
	Status              string       `json:"status"`
	Platform            Platform     `json:"platform"`
	LastDeliveredGitSHA string       `json:"lastDeliveredGitSha"`
	LastDeliveredKind   DeliveryKind `json:"lastDeliveredKind"`
	DeliverySequence    int64        `json:"deliverySequence"`
	RuntimeVersion      string       `json:"runtimeVersion,omitempty"`
	UpdateID            string       `json:"updateId,omitempty"`
	BuildNumber         int64        `json:"buildNumber,omitempty"`
	UpdatedAt           time.Time    `json:"updatedAt"`
	Deduplicated        bool         `json:"deduplicated,omitempty"`
}

func (s *Server) handleDeliveryStatePlatform(w http.ResponseWriter, r *http.Request, rawPlatform string) {
	if !s.requireBearer(w, r) {
		return
	}
	platform := Platform(rawPlatform)
	if !platform.Valid() {
		writeJSONError(w, http.StatusBadRequest, "invalid_platform", "platform must be ios or android")
		return
	}

	switch r.Method {
	case http.MethodGet, http.MethodHead:
		rec, err := s.store.GetDeliveryState(r.Context(), platform)
		if err != nil {
			if errors.Is(err, ErrNotFound) {
				writeJSONError(w, http.StatusNotFound, "not_found", "delivery state not found for platform")
				return
			}
			s.logger.Error("get delivery state failed", "platform", platform, "err", err)
			writeJSONError(w, http.StatusInternalServerError, "internal_error", "failed to load delivery state")
			return
		}
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		w.WriteHeader(http.StatusOK)
		if r.Method == http.MethodHead {
			return
		}
		_ = json.NewEncoder(w).Encode(rec)

	case http.MethodPut:
		idempotencyKey := strings.TrimSpace(r.Header.Get("Idempotency-Key"))
		if idempotencyKey != "" && !ValidIdempotencyKey(idempotencyKey) {
			writeJSONError(w, http.StatusBadRequest, "invalid_idempotency_key", "Idempotency-Key must be 1-128 chars of [A-Za-z0-9._:-]")
			return
		}

		var body putDeliveryStatePayload
		if !decodeStrictJSONBody(w, r, s.maxMetadataBytes, &body) {
			return
		}
		if body.Platform != "" && body.Platform != platform {
			writeJSONError(w, http.StatusBadRequest, "platform_mismatch", "body platform does not match URL path platform")
			return
		}
		if !ValidGitSHA(body.LastDeliveredGitSHA) {
			writeJSONError(w, http.StatusBadRequest, "invalid_git_sha", "lastDeliveredGitSha must be a 40- or 64-char lowercase hex commit SHA")
			return
		}
		if !body.LastDeliveredKind.Valid() {
			writeJSONError(w, http.StatusBadRequest, "invalid_delivery_kind", "lastDeliveredKind must be ota or native")
			return
		}
		if body.DeliverySequence <= 0 {
			writeJSONError(w, http.StatusBadRequest, "invalid_sequence", "deliverySequence must be > 0")
			return
		}
		if body.RuntimeVersion != "" && !validRuntimeVersion(body.RuntimeVersion) {
			writeJSONError(w, http.StatusBadRequest, "invalid_runtime_version", "runtimeVersion must be a safe identifier")
			return
		}
		if body.UpdateID != "" && !ValidUUID(body.UpdateID) {
			writeJSONError(w, http.StatusBadRequest, "invalid_update_id", "updateId must be a valid UUID")
			return
		}
		if body.BuildNumber < 0 {
			writeJSONError(w, http.StatusBadRequest, "invalid_build_number", "buildNumber must be >= 0")
			return
		}

		var updatedAtPtr *time.Time
		rawUpdatedAt := strings.TrimSpace(body.UpdatedAt)
		if rawUpdatedAt != "" {
			parsed, err := time.Parse(time.RFC3339Nano, rawUpdatedAt)
			if err != nil {
				writeJSONError(w, http.StatusBadRequest, "invalid_updated_at", "updatedAt must be RFC3339/ISO-8601")
				return
			}
			utc := parsed.UTC()
			updatedAtPtr = &utc
		}

		res, err := s.store.PutDeliveryState(r.Context(), PutDeliveryStateRequest{
			Platform:            platform,
			LastDeliveredGitSHA: body.LastDeliveredGitSHA,
			LastDeliveredKind:   body.LastDeliveredKind,
			DeliverySequence:    body.DeliverySequence,
			RuntimeVersion:      body.RuntimeVersion,
			UpdateID:            body.UpdateID,
			BuildNumber:         body.BuildNumber,
			UpdatedAt:           updatedAtPtr,
			RawUpdatedAt:        rawUpdatedAt,
			IdempotencyKey:      idempotencyKey,
		})
		if err != nil {
			switch {
			case errors.Is(err, ErrStaleSequence):
				writeJSONError(w, http.StatusConflict, "stale_sequence", err.Error())
			case errors.Is(err, ErrIdempotencyConflict):
				writeJSONError(w, http.StatusConflict, "idempotency_conflict", err.Error())
			default:
				s.logger.Error("put delivery state failed", "platform", platform, "err", err)
				writeJSONError(w, http.StatusInternalServerError, "internal_error", "failed to persist delivery state")
			}
			return
		}

		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Cache-Control", "no-store")
		w.WriteHeader(http.StatusOK)
		_ = json.NewEncoder(w).Encode(putDeliveryStateResponse{
			Status:              "updated",
			Platform:            res.DeliveryState.Platform,
			LastDeliveredGitSHA: res.DeliveryState.LastDeliveredGitSHA,
			LastDeliveredKind:   res.DeliveryState.LastDeliveredKind,
			DeliverySequence:    res.DeliveryState.DeliverySequence,
			RuntimeVersion:      res.DeliveryState.RuntimeVersion,
			UpdateID:            res.DeliveryState.UpdateID,
			BuildNumber:         res.DeliveryState.BuildNumber,
			UpdatedAt:           res.DeliveryState.UpdatedAt,
			Deduplicated:        res.Deduplicated,
		})

	default:
		w.Header().Set("Allow", "GET, HEAD, PUT")
		writeJSONError(w, http.StatusMethodNotAllowed, "method_not_allowed", "only GET, HEAD, and PUT are supported")
	}
}
