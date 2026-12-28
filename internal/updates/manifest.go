package updates

import (
	"bytes"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"mime"
	"net/url"
	"strings"
	"time"
	"unicode/utf8"
)

// PublishMetadata is the outer metadata JSON part sent alongside the raw signed
// manifest bytes and binary assets in POST /api/publish. Every field is checked
// for exact consistency against the RSA-signed manifest payload.
type PublishMetadata struct {
	Platform        Platform `json:"platform"`
	RuntimeVersion  string   `json:"runtimeVersion"`
	UpdateID        string   `json:"updateId"`
	GitSHA          string   `json:"gitSha"`
	PublishSequence int64    `json:"publishSequence"`
	Signature       string   `json:"signature"`
}

// Manifest models the validated subset of an Expo Updates Protocol v1 manifest.
type Manifest struct {
	ID             string          `json:"id"`
	CreatedAt      string          `json:"createdAt"`
	RuntimeVersion string          `json:"runtimeVersion"`
	LaunchAsset    ManifestAsset   `json:"launchAsset"`
	Assets         []ManifestAsset `json:"assets"`
	Metadata       map[string]any  `json:"metadata"`
	Extra          ManifestExtra   `json:"extra"`
}

// ManifestAsset describes one asset referenced by a Protocol v1 manifest.
type ManifestAsset struct {
	Hash          string `json:"hash"`
	Key           string `json:"key"`
	ContentType   string `json:"contentType"`
	FileExtension string `json:"fileExtension,omitempty"`
	URL           string `json:"url"`
}

// ManifestExtra carries Expo client configuration and Outpost build provenance.
type ManifestExtra struct {
	ExpoClient ExpoClientExtra `json:"expoClient"`
}

// ExpoClientExtra carries the app.config extra block embedded in the OTA manifest.
type ExpoClientExtra struct {
	Extra ExpoClientInnerExtra `json:"extra"`
}

// ExpoClientInnerExtra holds the Outpost-specific build provenance block.
type ExpoClientInnerExtra struct {
	OutpostBuild OutpostBuildExtra `json:"outpostBuild"`
}

// OutpostBuildExtra binds platform, gitSha, and monotonic publishSequence inside
// the RSA-signed manifest JSON.
type OutpostBuildExtra struct {
	GitSHA          string   `json:"gitSha"`
	Platform        Platform `json:"platform"`
	PublishSequence int64    `json:"publishSequence"`
}

type requiredAsset struct {
	sha256Hex     string
	base64URLHash string
	contentType   string
}

// ValidSHA256Hex reports whether s is a strict 64-character lowercase hex digest.
func ValidSHA256Hex(s string) bool {
	if len(s) != 64 {
		return false
	}
	for i := 0; i < 64; i++ {
		c := s[i]
		if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')) {
			return false
		}
	}
	return true
}

// ValidUUID reports whether s is a canonical 36-character UUID (8-4-4-4-12 hex).
func ValidUUID(s string) bool {
	if len(s) != 36 {
		return false
	}
	for i := 0; i < 36; i++ {
		c := s[i]
		switch i {
		case 8, 13, 18, 23:
			if c != '-' {
				return false
			}
		default:
			if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F')) {
				return false
			}
		}
	}
	return true
}

// ValidGitSHA reports whether s is a full 40-character (SHA-1) or 64-character
// (SHA-256) lowercase hexadecimal Git commit SHA.
func ValidGitSHA(s string) bool {
	if len(s) != 40 && len(s) != 64 {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if !((c >= '0' && c <= '9') || (c >= 'a' && c <= 'f')) {
			return false
		}
	}
	return true
}

// ValidIdempotencyKey reports whether s is a safe 1..128 character key made of
// ASCII letters, digits, '.', '_', ':', or '-'.
func ValidIdempotencyKey(s string) bool {
	if len(s) == 0 || len(s) > 128 {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if !((c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') || c == '.' || c == '_' || c == ':' || c == '-') {
			return false
		}
	}
	return true
}

func validatePublishMetadata(meta PublishMetadata) error {
	if !meta.Platform.Valid() {
		return fmt.Errorf("updates: metadata.platform must be ios or android")
	}
	if !validRuntimeVersion(meta.RuntimeVersion) {
		return fmt.Errorf("updates: metadata.runtimeVersion is invalid")
	}
	if !ValidUUID(meta.UpdateID) {
		return fmt.Errorf("updates: metadata.updateId must be a valid UUID")
	}
	if !ValidGitSHA(meta.GitSHA) {
		return fmt.Errorf("updates: metadata.gitSha must be a 40- or 64-char lowercase hex commit SHA")
	}
	if meta.PublishSequence <= 0 {
		return fmt.Errorf("updates: metadata.publishSequence must be > 0")
	}
	if strings.TrimSpace(meta.Signature) == "" {
		return fmt.Errorf("updates: metadata.signature is required")
	}
	return nil
}

func validateManifestAndExtractAssets(rawManifest []byte, meta PublishMetadata, allowInsecureHTTP bool) (map[string]requiredAsset, error) {
	if !utf8.Valid(rawManifest) {
		return nil, fmt.Errorf("updates: manifest bytes must be valid UTF-8")
	}
	var m Manifest
	if err := json.Unmarshal(rawManifest, &m); err != nil {
		return nil, fmt.Errorf("updates: invalid manifest JSON: %w", err)
	}

	if !ValidUUID(m.ID) {
		return nil, fmt.Errorf("updates: manifest.id must be a valid UUID")
	}
	if m.ID != meta.UpdateID {
		return nil, fmt.Errorf("updates: metadata.updateId %q does not match manifest.id %q", meta.UpdateID, m.ID)
	}
	if m.CreatedAt == "" {
		return nil, fmt.Errorf("updates: manifest.createdAt is required")
	}
	if _, err := time.Parse(time.RFC3339Nano, m.CreatedAt); err != nil {
		return nil, fmt.Errorf("updates: manifest.createdAt must be ISO-8601/RFC3339: %w", err)
	}
	if !validRuntimeVersion(m.RuntimeVersion) {
		return nil, fmt.Errorf("updates: manifest.runtimeVersion is invalid")
	}
	if m.RuntimeVersion != meta.RuntimeVersion {
		return nil, fmt.Errorf("updates: metadata.runtimeVersion %q does not match manifest.runtimeVersion %q", meta.RuntimeVersion, m.RuntimeVersion)
	}
	if m.Assets == nil {
		return nil, fmt.Errorf("updates: manifest.assets array is required")
	}
	if m.Metadata == nil {
		return nil, fmt.Errorf("updates: manifest.metadata object is required")
	}

	ob := m.Extra.ExpoClient.Extra.OutpostBuild
	if ob.Platform != meta.Platform {
		return nil, fmt.Errorf("updates: metadata.platform %q does not match manifest extra.expoClient.extra.outpostBuild.platform %q", meta.Platform, ob.Platform)
	}
	if ob.GitSHA != meta.GitSHA {
		return nil, fmt.Errorf("updates: metadata.gitSha %q does not match manifest extra.expoClient.extra.outpostBuild.gitSha %q", meta.GitSHA, ob.GitSHA)
	}
	if ob.PublishSequence != meta.PublishSequence {
		return nil, fmt.Errorf("updates: metadata.publishSequence %d does not match manifest extra.expoClient.extra.outpostBuild.publishSequence %d", meta.PublishSequence, ob.PublishSequence)
	}

	required := make(map[string]requiredAsset, 1+len(m.Assets))
	addAsset := func(label string, a ManifestAsset) error {
		req, err := validateManifestAsset(label, a, allowInsecureHTTP)
		if err != nil {
			return err
		}
		if prev, exists := required[req.sha256Hex]; exists {
			if prev.base64URLHash != req.base64URLHash || prev.contentType != req.contentType {
				return fmt.Errorf("updates: conflicting manifest entries for asset %s", req.sha256Hex)
			}
			return nil
		}
		required[req.sha256Hex] = req
		return nil
	}

	if err := addAsset("launchAsset", m.LaunchAsset); err != nil {
		return nil, err
	}
	for i, a := range m.Assets {
		if err := addAsset(fmt.Sprintf("assets[%d]", i), a); err != nil {
			return nil, err
		}
	}
	return required, nil
}

func validateManifestAsset(label string, a ManifestAsset, allowInsecureHTTP bool) (requiredAsset, error) {
	if strings.TrimSpace(a.Key) == "" {
		return requiredAsset{}, fmt.Errorf("updates: %s.key is required", label)
	}
	if strings.TrimSpace(a.ContentType) == "" {
		return requiredAsset{}, fmt.Errorf("updates: %s.contentType is required", label)
	}
	if _, _, err := mime.ParseMediaType(a.ContentType); err != nil {
		return requiredAsset{}, fmt.Errorf("updates: %s.contentType %q is invalid: %w", label, a.ContentType, err)
	}

	// Base64URL without padding (RFC 4648 section 5, 32-byte SHA-256 => 43 chars).
	if len(a.Hash) != 43 || strings.ContainsRune(a.Hash, '=') {
		return requiredAsset{}, fmt.Errorf("updates: %s.hash must be unpadded Base64URL SHA-256", label)
	}
	hashBytes, err := base64.RawURLEncoding.Strict().DecodeString(a.Hash)
	if err != nil || len(hashBytes) != 32 {
		return requiredAsset{}, fmt.Errorf("updates: %s.hash must be valid unpadded Base64URL SHA-256", label)
	}

	parsedURL, err := url.Parse(a.URL)
	if err != nil {
		return requiredAsset{}, fmt.Errorf("updates: %s.url is invalid: %w", label, err)
	}
	if parsedURL.Host == "" {
		return requiredAsset{}, fmt.Errorf("updates: %s.url must be an absolute URL", label)
	}
	switch parsedURL.Scheme {
	case "https":
	case "http":
		if !allowInsecureHTTP {
			return requiredAsset{}, fmt.Errorf("updates: %s.url must use https", label)
		}
	default:
		return requiredAsset{}, fmt.Errorf("updates: %s.url scheme %q is unsupported", label, parsedURL.Scheme)
	}
	if parsedURL.RawQuery != "" || parsedURL.Fragment != "" {
		return requiredAsset{}, fmt.Errorf("updates: %s.url must not contain query or fragment", label)
	}
	const assetPathPrefix = "/api/assets/"
	if !strings.HasPrefix(parsedURL.Path, assetPathPrefix) {
		return requiredAsset{}, fmt.Errorf("updates: %s.url path must start with %s", label, assetPathPrefix)
	}
	shaHex := strings.TrimPrefix(parsedURL.Path, assetPathPrefix)
	if !ValidSHA256Hex(shaHex) {
		return requiredAsset{}, fmt.Errorf("updates: %s.url asset digest must be 64-char lowercase hex", label)
	}
	hexBytes, err := hex.DecodeString(shaHex)
	if err != nil || !bytes.Equal(hexBytes, hashBytes) {
		return requiredAsset{}, fmt.Errorf("updates: %s.hash Base64URL digest does not match URL hex digest %s", label, shaHex)
	}

	return requiredAsset{
		sha256Hex:     shaHex,
		base64URLHash: a.Hash,
		contentType:   a.ContentType,
	}, nil
}
