package config_test

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/config"
)

func TestS3NormalizationAndOverlap(t *testing.T) {
	t.Parallel()

	norm, err := config.ValidateS3Settings(config.S3Settings{
		Endpoint:  "https://S3.Example.COM:443/",
		Region:    "",
		Bucket:    "my-bucket",
		Prefix:    "/team/docs/",
		PathStyle: true,
	}, false)
	if err != nil {
		t.Fatalf("ValidateS3Settings failed: %v", err)
	}
	if norm.Endpoint != "https://s3.example.com:443" {
		t.Fatalf("endpoint = %q", norm.Endpoint)
	}
	if norm.Region != "us-east-1" {
		t.Fatalf("region = %q, want us-east-1", norm.Region)
	}
	if norm.Prefix != "team/docs" {
		t.Fatalf("prefix = %q, want team/docs", norm.Prefix)
	}

	// Default port equivalence (:443 vs omitted, :80 vs omitted).
	if !config.S3LocationsOverlap("https://s3.example.com:443", "b", "team", "https://S3.EXAMPLE.COM/", "b", "team/sub") {
		t.Fatal("expected parent/child prefix with equivalent endpoint to overlap")
	}
	if config.S3LocationsOverlap("https://s3.example.com", "b", "team", "https://s3.example.com", "b", "team-2") {
		t.Fatal("sibling prefix team vs team-2 must not overlap")
	}
	if !config.S3LocationsOverlap("http://127.0.0.1:80", "b", "", "http://127.0.0.1", "b", "any/prefix") {
		t.Fatal("bucket root must overlap any prefix in the same bucket")
	}
	if config.S3LocationsOverlap("https://s3.example.com", "b", "team", "https://s3.example.com", "other", "team") {
		t.Fatal("different buckets must not overlap")
	}
	if config.S3LocationsOverlap("https://s3.example.com", "b", "team", "https://other.example.com", "b", "team") {
		t.Fatal("different endpoints must not overlap")
	}

	// Invalid inputs rejected.
	for _, bad := range []config.S3Settings{
		{Endpoint: "ftp://s3.example.com", Bucket: "b", PathStyle: true},
		{Endpoint: "https://s3.example.com/path", Bucket: "b", PathStyle: false},
		{Endpoint: "https://user:pass@s3.example.com", Bucket: "b", PathStyle: true},
		{Endpoint: "https://s3.example.com", Bucket: "bad/bucket", PathStyle: true},
		{Endpoint: "https://s3.example.com", Bucket: "b", Prefix: "a/../b", PathStyle: true},
		{Endpoint: "https://s3.example.com", Bucket: "b", Prefix: "a//b", PathStyle: true},
	} {
		if _, err := config.ValidateS3Settings(bad, false); err == nil {
			t.Fatalf("expected invalid S3Settings to fail: %+v", bad)
		}
	}
}

func TestS3ConfigPrecedenceAndWorkspaceOverrides(t *testing.T) {
	t.Parallel()

	dir := t.TempDir()
	tomlPath := filepath.Join(dir, "outpost.toml")
	tomlData := `
[storage]
backend = "s3"

[storage.s3]
endpoint = "https://toml.example.com"
region = "eu-west-1"
bucket = "toml-bucket"
prefix = "root"
path_style = true
access_key_id = "toml-ak"
secret_access_key = "toml-sk"

[storage.workspace_s3_overrides.alice]
endpoint = "https://alice.example.com"
bucket = "alice-bucket"
prefix = "files"
path_style = true
access_key_id = "alice-ak"
secret_access_key = "alice-sk"

[storage.workspace_local_roots]
bob = "` + dir + `"
`
	if err := os.WriteFile(tomlPath, []byte(tomlData), 0o600); err != nil {
		t.Fatal(err)
	}

	// Env overrides TOML for both Instance default S3 and workspace override (switching bob from local to S3).
	cfg, err := config.Resolve(config.Input{
		TOMLPath: tomlPath,
		Env: map[string]string{
			"OUTPOST_DATA_DIR":                     dir,
			"OUTPOST_STORAGE_S3_ENDPOINT":          "https://env.example.com",
			"OUTPOST_STORAGE_S3_BUCKET":            "env-bucket",
			"OUTPOST_STORAGE_S3_ACCESS_KEY_ID":     "env-ak",
			"OUTPOST_STORAGE_S3_SECRET_ACCESS_KEY": "env-sk",
			"OUTPOST_WORKSPACE_S3_OVERRIDES":       `{"bob":{"endpoint":"https://bob.example.com","bucket":"bob-bucket","prefix":"docs","path_style":true,"access_key_id":"bob-ak","secret_access_key":"bob-sk"}}`,
		},
		DBSettings: map[string]string{
			"storage.backend":     "local",
			"storage.s3.endpoint": "https://db.example.com",
			"storage.s3.bucket":   "db-bucket",
		},
	})
	if err != nil {
		t.Fatalf("Resolve failed: %v", err)
	}
	if cfg.StorageBackend != "s3" {
		t.Fatalf("StorageBackend = %q, want s3", cfg.StorageBackend)
	}
	if cfg.StorageS3.Endpoint != "https://env.example.com" || cfg.StorageS3.Bucket != "env-bucket" {
		t.Fatalf("env did not override toml/db: %+v", cfg.StorageS3)
	}
	if cfg.StorageS3.Region != "eu-west-1" {
		t.Fatalf("region = %q, want eu-west-1 from toml", cfg.StorageS3.Region)
	}
	if s, _ := cfg.Setting("storage.s3.endpoint"); s.Source != config.SourceEnv || !s.Locked {
		t.Fatalf("endpoint setting = %+v, want env locked", s)
	}
	if s, _ := cfg.Setting("storage.s3.region"); s.Source != config.SourceTOML || !s.Locked {
		t.Fatalf("region setting = %+v, want toml locked", s)
	}

	s3Overrides := cfg.WorkspaceS3Overrides()
	aliceS3, ok := s3Overrides["alice"]
	if !ok || aliceS3.Source != config.SourceTOML || aliceS3.Bucket != "alice-bucket" {
		t.Fatalf("alice S3 override = %+v (ok=%v)", aliceS3, ok)
	}
	bobS3, ok := s3Overrides["bob"]
	if !ok || bobS3.Source != config.SourceEnv || bobS3.Bucket != "bob-bucket" {
		t.Fatalf("bob S3 override = %+v (ok=%v)", bobS3, ok)
	}
	if _, ok := cfg.WorkspaceLocalRoots()["bob"]; ok {
		t.Fatal("env S3 override for bob should supersede toml local override")
	}

	// Same-layer conflict between workspace_local_roots and workspace_s3_overrides is rejected.
	if _, err := config.Resolve(config.Input{
		Env: map[string]string{
			"OUTPOST_DATA_DIR":               dir,
			"OUTPOST_WORKSPACE_LOCAL_ROOTS":  `{"carol":"/tmp"}`,
			"OUTPOST_WORKSPACE_S3_OVERRIDES": `{"carol":{"endpoint":"https://c.example.com","bucket":"c","path_style":true,"access_key_id":"ak","secret_access_key":"sk"}}`,
		},
	}); err == nil {
		t.Fatal("expected same-layer conflict between workspace_local_roots and workspace_s3_overrides to fail")
	}
}
