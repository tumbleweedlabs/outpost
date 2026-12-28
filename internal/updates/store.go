package updates

import (
	"context"
	"errors"
	"io"
	"time"
)

// Platform identifies a supported Expo Updates mobile platform.
type Platform string

const (
	PlatformIOS     Platform = "ios"
	PlatformAndroid Platform = "android"
)

// Valid reports whether p is a supported platform ("ios" or "android").
func (p Platform) Valid() bool {
	return p == PlatformIOS || p == PlatformAndroid
}

var (
	// ErrNotFound indicates the requested update or asset does not exist.
	ErrNotFound = errors.New("updates: not found")
	// ErrStaleSequence indicates a publish arrived with a sequence not strictly
	// greater than the latest accepted sequence for the platform.
	ErrStaleSequence = errors.New("updates: stale publish sequence")
	// ErrIdempotencyConflict indicates an Idempotency-Key was reused with a
	// different publish payload.
	ErrIdempotencyConflict = errors.New("updates: idempotency key conflict")
)

// StoredUpdate is a verified, signed Expo Updates Protocol v1 manifest stored
// for a specific (platform, runtimeVersion).
type StoredUpdate struct {
	Platform        Platform
	RuntimeVersion  string
	UpdateID        string
	GitSHA          string
	PublishSequence int64
	Signature       string
	ManifestBytes   []byte
	PublishedAt     time.Time
}

// StoredAsset is a content-addressed asset stream returned by Store.GetAsset.
type StoredAsset struct {
	SHA256      string
	ContentType string
	Size        int64
	Body        io.ReadCloser
}

// PublishAsset describes one verified asset uploaded as part of a publish.
//
// Both StagedPath and Open are valid strictly for the duration of the
// Store.PublishUpdate call; the HTTP handler removes the per-request staging
// directory immediately after PublishUpdate returns. Durable filesystem stores
// sharing a filesystem with ServerConfig.TempDir may atomically rename
// StagedPath into permanent storage or read bytes via Open before returning.
type PublishAsset struct {
	SHA256        string
	Base64URLHash string
	ContentType   string
	Size          int64
	StagedPath    string
	Open          func() (io.ReadCloser, error)
}

// PublishRequest is the fully validated, signature-verified publish payload
// handed from the HTTP handler to the Store persistence seam.
type PublishRequest struct {
	Platform        Platform
	RuntimeVersion  string
	UpdateID        string
	GitSHA          string
	PublishSequence int64
	IdempotencyKey  string
	Signature       string
	ManifestBytes   []byte
	Assets          []PublishAsset
}

// PublishResult summarizes a committed (or idempotently deduplicated) publish.
type PublishResult struct {
	Update       StoredUpdate
	Deduplicated bool
}

// Store is the persistence seam used by the Expo Updates Protocol v1 HTTP
// service.
type Store interface {
	GetActiveUpdate(ctx context.Context, platform Platform, runtimeVersion string) (*StoredUpdate, error)
	GetAsset(ctx context.Context, sha256Hex string) (*StoredAsset, error)
	// PublishUpdate commits a verified manifest and its staged assets.
	// PublishAsset.StagedPath and PublishAsset.Open are valid only until
	// PublishUpdate returns.
	PublishUpdate(ctx context.Context, req PublishRequest) (*PublishResult, error)
}
