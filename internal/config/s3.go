package config

import (
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"net/url"
	"path"
	"path/filepath"
	"strings"
	"unicode"
)

// S3Settings holds Instance-default or per-Workspace S3-compatible storage configuration.
type S3Settings struct {
	Endpoint        string `json:"endpoint"`
	Region          string `json:"region"`
	Bucket          string `json:"bucket"`
	Prefix          string `json:"prefix"`
	PathStyle       bool   `json:"path_style"`
	AccessKeyID     string `json:"access_key_id"`
	SecretAccessKey string `json:"secret_access_key"`
}

// WorkspaceS3View exposes non-secret S3 setup metadata for Admin configuration.
type WorkspaceS3View struct {
	Write              bool   `json:"write"`
	Delete             bool   `json:"delete"`
	Endpoint           string `json:"endpoint"`
	Region             string `json:"region"`
	Bucket             string `json:"bucket"`
	Prefix             string `json:"prefix"`
	PathStyle          bool   `json:"path_style"`
	AccessKeyIDSet     bool   `json:"access_key_id_set"`
	SecretAccessKeySet bool   `json:"secret_access_key_set"`
}

// InviteStorageView exposes non-secret pre-assigned storage metadata on an Invite.
type InviteStorageView struct {
	Backend   string           `json:"backend" enum:"default,local,s3" doc:"Pre-assigned Storage Backend for the invited User."`
	LocalRoot string           `json:"local_root,omitempty" doc:"Pre-assigned absolute local directory path, when backend is \"local\"."`
	S3        *WorkspaceS3View `json:"s3,omitempty" doc:"Non-secret pre-assigned S3 storage metadata, when backend is \"s3\"."`
}

// Stored S3 permission levels persisted in workspace_s3_overrides.permissions
// and invite_storage_assignments.s3_permissions.
const (
	S3PermLegacy int64 = iota
	S3PermRead
	S3PermWrite
	S3PermDelete
)

// S3PermissionFlags reports the write and delete booleans for a stored S3 permission level.
func S3PermissionFlags(permissions int64) (write, del bool) {
	return permissions != S3PermRead, permissions == S3PermLegacy || permissions == S3PermDelete
}

// SameCredentialTarget requires the same URL scheme and bucket addressing
// style before stored credentials may be reused.
func (s S3Settings) SameCredentialTarget(other S3Settings) bool {
	return s.Endpoint == other.Endpoint && s.Bucket == other.Bucket && s.PathStyle == other.PathStyle
}

// WorkspaceS3Override records a boot-time S3 override for a single Workspace storage slug.
type WorkspaceS3Override struct {
	S3Settings
	Source Source
}

// WorkspaceS3Overrides returns the boot-time S3 Workspace overrides keyed by storage slug.
func (c *Config) WorkspaceS3Overrides() map[string]WorkspaceS3Override {
	return maps.Clone(c.workspaceS3Overrides)
}

func s3Fields() []FieldSpec {
	return []FieldSpec{
		{
			Key:             "storage.backend",
			EnvVar:          "OUTPOST_STORAGE_BACKEND",
			Type:            TypeString,
			Default:         "local",
			Scope:           ScopeRuntime,
			RestartRequired: true,
			Description:     "Default Storage Backend for the Instance: local or s3.",
		},
		{
			Key:             "storage.s3.endpoint",
			EnvVar:          "OUTPOST_STORAGE_S3_ENDPOINT",
			Type:            TypeString,
			Default:         "",
			Scope:           ScopeRuntime,
			RestartRequired: true,
			Description:     "HTTP or HTTPS endpoint URL for the default S3-compatible Storage Backend.",
		},
		{
			Key:             "storage.s3.region",
			EnvVar:          "OUTPOST_STORAGE_S3_REGION",
			Type:            TypeString,
			Default:         "us-east-1",
			Scope:           ScopeRuntime,
			RestartRequired: true,
			Description:     "Signing region for the default S3-compatible Storage Backend.",
		},
		{
			Key:             "storage.s3.bucket",
			EnvVar:          "OUTPOST_STORAGE_S3_BUCKET",
			Type:            TypeString,
			Default:         "",
			Scope:           ScopeRuntime,
			RestartRequired: true,
			Description:     "Bucket name for the default S3-compatible Storage Backend.",
		},
		{
			Key:             "storage.s3.prefix",
			EnvVar:          "OUTPOST_STORAGE_S3_PREFIX",
			Type:            TypeString,
			Default:         "",
			Scope:           ScopeRuntime,
			RestartRequired: true,
			Description:     "Optional key prefix inside the default S3 bucket. Workspaces live under <prefix>/users/<storage_slug>/.",
		},
		{
			Key:             "storage.s3.path_style",
			EnvVar:          "OUTPOST_STORAGE_S3_PATH_STYLE",
			Type:            TypeBool,
			Default:         true,
			Scope:           ScopeRuntime,
			RestartRequired: true,
			Description:     "Use path-style S3 URLs (<endpoint>/<bucket>/<key>) instead of virtual-hosted bucket URLs.",
		},
		{
			Key:             "storage.s3.access_key_id",
			EnvVar:          "OUTPOST_STORAGE_S3_ACCESS_KEY_ID",
			Type:            TypeString,
			Default:         "",
			Scope:           ScopeRuntime,
			RestartRequired: true,
			Sensitive:       true,
			Description:     "Access key ID for the default S3-compatible Storage Backend, encrypted when stored in SQLite.",
		},
		{
			Key:             "storage.s3.secret_access_key",
			EnvVar:          "OUTPOST_STORAGE_S3_SECRET_ACCESS_KEY",
			Type:            TypeString,
			Default:         "",
			Scope:           ScopeRuntime,
			RestartRequired: true,
			Sensitive:       true,
			Description:     "Secret access key for the default S3-compatible Storage Backend, encrypted when stored in SQLite.",
		},
		{
			Key:             "storage.workspace_s3_overrides",
			EnvVar:          "OUTPOST_WORKSPACE_S3_OVERRIDES",
			Type:            TypeStringMap,
			Default:         map[string]string{},
			Scope:           ScopeInfra,
			RestartRequired: true,
			Sensitive:       true,
			Description:     "Managed per-Workspace S3 overrides by storage slug. Use a JSON object in the environment or TOML subtables.",
		},
	}
}

func (s *S3Settings) assign(key string, val any) bool {
	switch key {
	case "storage.s3.endpoint":
		s.Endpoint = strings.TrimSpace(val.(string))
	case "storage.s3.region":
		s.Region = strings.TrimSpace(val.(string))
	case "storage.s3.bucket":
		s.Bucket = val.(string)
	case "storage.s3.prefix":
		s.Prefix = val.(string)
	case "storage.s3.path_style":
		s.PathStyle = val.(bool)
	case "storage.s3.access_key_id":
		s.AccessKeyID = val.(string)
	case "storage.s3.secret_access_key":
		s.SecretAccessKey = val.(string)
	default:
		return false
	}
	return true
}

func (c *Config) validateStorage() error {
	switch c.StorageBackend {
	case "local", "s3":
	default:
		return fmt.Errorf("config storage.backend %q must be local or s3", c.StorageBackend)
	}
	if c.StorageBackend == "s3" {
		validated, err := ValidateS3Settings(c.StorageS3, true)
		if err != nil {
			return fmt.Errorf("config storage.s3: %w", err)
		}
		c.StorageS3 = validated
		return nil
	}
	// Validate any configured S3 fields even while local is selected.
	if c.StorageS3.Endpoint != "" {
		ep, err := NormalizeS3Endpoint(c.StorageS3.Endpoint)
		if err != nil {
			return fmt.Errorf("config storage.s3.endpoint: %w", err)
		}
		c.StorageS3.Endpoint = ep
	}
	if c.StorageS3.Bucket != "" {
		b, err := NormalizeS3Bucket(c.StorageS3.Bucket)
		if err != nil {
			return fmt.Errorf("config storage.s3.bucket: %w", err)
		}
		c.StorageS3.Bucket = b
	}
	if c.StorageS3.Prefix != "" {
		p, err := NormalizeS3Prefix(c.StorageS3.Prefix)
		if err != nil {
			return fmt.Errorf("config storage.s3.prefix: %w", err)
		}
		c.StorageS3.Prefix = p
	}
	if c.StorageS3.Region != "" {
		if err := ValidateS3Region(c.StorageS3.Region); err != nil {
			return fmt.Errorf("config storage.s3.region: %w", err)
		}
	}
	return nil
}

// ValidateS3Settings normalizes and validates an S3-compatible backend configuration.
func ValidateS3Settings(s S3Settings, requireCredentials bool) (S3Settings, error) {
	ep, err := NormalizeS3Endpoint(s.Endpoint)
	if err != nil {
		return S3Settings{}, err
	}
	bucket, err := NormalizeS3Bucket(s.Bucket)
	if err != nil {
		return S3Settings{}, err
	}
	prefix, err := NormalizeS3Prefix(s.Prefix)
	if err != nil {
		return S3Settings{}, err
	}
	region := strings.TrimSpace(s.Region)
	if region == "" {
		region = "us-east-1"
	}
	if err := ValidateS3Region(region); err != nil {
		return S3Settings{}, err
	}
	if !s.PathStyle {
		u, _ := url.Parse(ep)
		if u != nil && strings.Trim(u.Path, "/") != "" {
			return S3Settings{}, errors.New("virtual-hosted style cannot be used with an endpoint containing a path")
		}
	}
	if requireCredentials {
		if strings.TrimSpace(s.AccessKeyID) == "" {
			return S3Settings{}, errors.New("access key ID is required")
		}
		if s.SecretAccessKey == "" {
			return S3Settings{}, errors.New("secret access key is required")
		}
	}
	if len(s.AccessKeyID) > 4096 || len(s.SecretAccessKey) > 4096 {
		return S3Settings{}, errors.New("credentials exceed maximum length")
	}
	s.Endpoint = ep
	s.Bucket = bucket
	s.Prefix = prefix
	s.Region = region
	return s, nil
}

// NormalizeS3Endpoint validates and normalizes an S3 HTTP(S) endpoint URL.
func NormalizeS3Endpoint(raw string) (string, error) {
	raw = strings.TrimSpace(raw)
	if raw == "" || len(raw) > 2048 || strings.ContainsAny(raw, "?#\\\x00") {
		return "", errors.New("endpoint must be a valid http:// or https:// URL without query or fragment")
	}
	u, err := url.Parse(raw)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Hostname() == "" || u.User != nil {
		return "", errors.New("endpoint must be a valid http:// or https:// URL without userinfo")
	}
	u.Scheme = strings.ToLower(u.Scheme)
	u.Host = strings.ToLower(u.Host)
	u.Path = strings.TrimRight(u.Path, "/")
	u.RawPath = ""
	return u.String(), nil
}

// NormalizeS3Bucket validates an S3 bucket name.
func NormalizeS3Bucket(raw string) (string, error) {
	if raw == "" || strings.TrimSpace(raw) != raw || len(raw) > 255 ||
		strings.ContainsAny(raw, "/\\?#\x00") || strings.ContainsFunc(raw, unicode.IsControl) {
		return "", errors.New("bucket name must be non-empty without slashes, whitespace, or control characters")
	}
	return raw, nil
}

// NormalizeS3Prefix validates and normalizes an optional S3 key prefix (returned without leading or trailing slashes).
func NormalizeS3Prefix(raw string) (string, error) {
	if raw == "" {
		return "", nil
	}
	if strings.TrimSpace(raw) != raw || len(raw) > 1024 ||
		strings.ContainsAny(raw, "\\\x00") || strings.ContainsFunc(raw, unicode.IsControl) {
		return "", errors.New("prefix cannot contain backslashes, control characters, or surrounding whitespace")
	}
	trimmed := strings.Trim(raw, "/")
	if trimmed == "" {
		return "", nil
	}
	for part := range strings.SplitSeq(trimmed, "/") {
		if part == "" || part == "." || part == ".." {
			return "", errors.New("prefix cannot contain empty, '.', or '..' path segments")
		}
	}
	return trimmed, nil
}

// ValidateS3Region checks the S3 signing region string.
func ValidateS3Region(region string) error {
	if region == "" || strings.TrimSpace(region) != region || len(region) > 128 ||
		strings.ContainsAny(region, "/\\ \t\r\n\x00") || strings.ContainsFunc(region, unicode.IsControl) {
		return errors.New("region must be a non-empty identifier without whitespace or slashes")
	}
	return nil
}

// S3UsersPrefix returns the effective S3 key prefix under which default Workspaces live.
func S3UsersPrefix(basePrefix string) string {
	if basePrefix == "" {
		return "users"
	}
	return path.Join(basePrefix, "users")
}

// S3WorkspacePrefix returns the effective S3 key prefix for a Workspace on the Instance default S3 backend.
func S3WorkspacePrefix(basePrefix, slug string) string {
	return path.Join(S3UsersPrefix(basePrefix), slug)
}

// S3BucketIdentity returns a canonical identifier for an (endpoint, bucket) pair
// used to detect overlapping prefixes across equivalent endpoint spellings.
func S3BucketIdentity(endpoint, bucket string) string {
	u, err := url.Parse(endpoint)
	if err != nil {
		return strings.ToLower(strings.TrimRight(endpoint, "/")) + "\x00" + bucket
	}
	host := strings.ToLower(u.Hostname())
	port := u.Port()
	if (u.Scheme == "http" && port == "80") || (u.Scheme == "https" && port == "443") {
		port = ""
	}
	if port != "" {
		host += ":" + port
	}
	cleanPath := strings.Trim(u.Path, "/")
	return host + "/" + cleanPath + "\x00" + bucket
}

// S3PrefixesOverlap reports whether two normalized prefixes within the same bucket overlap.
func S3PrefixesOverlap(a, b string) bool {
	if a == "" || b == "" {
		return true
	}
	return a == b || strings.HasPrefix(a, b+"/") || strings.HasPrefix(b, a+"/")
}

// S3LocationsOverlap reports whether two S3 locations share any key namespace.
func S3LocationsOverlap(endpointA, bucketA, prefixA, endpointB, bucketB, prefixB string) bool {
	if endpointA == "" || bucketA == "" || endpointB == "" || bucketB == "" {
		return false
	}
	if S3BucketIdentity(endpointA, bucketA) != S3BucketIdentity(endpointB, bucketB) {
		return false
	}
	return S3PrefixesOverlap(prefixA, prefixB)
}

func resolveWorkspaceS3Overrides(env string, table any) (map[string]WorkspaceS3Override, error) {
	out := make(map[string]WorkspaceS3Override)
	if table != nil {
		entries, ok := table.(map[string]any)
		if !ok {
			return nil, errors.New("expected a table of S3 override objects keyed by storage slug")
		}
		for slug, raw := range entries {
			s3cfg, err := parseWorkspaceS3Entry(slug, raw)
			if err != nil {
				return nil, err
			}
			out[slug] = WorkspaceS3Override{S3Settings: s3cfg, Source: SourceTOML}
		}
	}
	if env != "" {
		var entries map[string]any
		if err := json.Unmarshal([]byte(env), &entries); err != nil || entries == nil {
			return nil, errors.New("expected a JSON object of S3 override objects keyed by storage slug")
		}
		for slug, raw := range entries {
			s3cfg, err := parseWorkspaceS3Entry(slug, raw)
			if err != nil {
				return nil, err
			}
			out[slug] = WorkspaceS3Override{S3Settings: s3cfg, Source: SourceEnv}
		}
	}
	return out, nil
}

func parseWorkspaceS3Entry(slug string, raw any) (S3Settings, error) {
	if !filepath.IsLocal(slug) || slug == "." || strings.ContainsAny(slug, "/\\\x00") {
		return S3Settings{}, fmt.Errorf("invalid storage slug %q", slug)
	}
	obj, ok := raw.(map[string]any)
	if !ok {
		return S3Settings{}, fmt.Errorf("storage slug %q requires an S3 configuration object", slug)
	}
	settings := S3Settings{Region: "us-east-1", PathStyle: true}
	for k, v := range obj {
		switch k {
		case "endpoint":
			s, ok := v.(string)
			if !ok {
				return S3Settings{}, fmt.Errorf("storage slug %q endpoint must be a string", slug)
			}
			settings.Endpoint = s
		case "region":
			s, ok := v.(string)
			if !ok {
				return S3Settings{}, fmt.Errorf("storage slug %q region must be a string", slug)
			}
			settings.Region = s
		case "bucket":
			s, ok := v.(string)
			if !ok {
				return S3Settings{}, fmt.Errorf("storage slug %q bucket must be a string", slug)
			}
			settings.Bucket = s
		case "prefix":
			s, ok := v.(string)
			if !ok {
				return S3Settings{}, fmt.Errorf("storage slug %q prefix must be a string", slug)
			}
			settings.Prefix = s
		case "path_style":
			b, ok := v.(bool)
			if !ok {
				return S3Settings{}, fmt.Errorf("storage slug %q path_style must be a boolean", slug)
			}
			settings.PathStyle = b
		case "access_key_id":
			s, ok := v.(string)
			if !ok {
				return S3Settings{}, fmt.Errorf("storage slug %q access_key_id must be a string", slug)
			}
			settings.AccessKeyID = s
		case "secret_access_key":
			s, ok := v.(string)
			if !ok {
				return S3Settings{}, fmt.Errorf("storage slug %q secret_access_key must be a string", slug)
			}
			settings.SecretAccessKey = s
		default:
			return S3Settings{}, fmt.Errorf("storage slug %q has unknown S3 field %q", slug, k)
		}
	}
	validated, err := ValidateS3Settings(settings, true)
	if err != nil {
		return S3Settings{}, fmt.Errorf("storage slug %q: %w", slug, err)
	}
	return validated, nil
}
