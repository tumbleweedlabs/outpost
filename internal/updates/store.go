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
	// ErrNotFound indicates the requested update, asset, fingerprint, or delivery
	// state record does not exist.
	ErrNotFound = errors.New("updates: not found")
	// ErrStaleSequence indicates a write arrived with a sequence not strictly
	// greater than the latest accepted sequence for the platform.
	ErrStaleSequence = errors.New("updates: stale sequence")
	// ErrRegressingBuildNumber indicates a native fingerprint registration
	// attempted to decrease the platform's recorded build number.
	ErrRegressingBuildNumber = errors.New("updates: regressing build number")
	// ErrIdempotencyConflict indicates an Idempotency-Key was reused with a
	// different request payload.
	ErrIdempotencyConflict = errors.New("updates: idempotency key conflict")
)

// DeliveryKind identifies whether a platform's latest delivery was an OTA
// bundle or a native binary build.
type DeliveryKind string

const (
	DeliveryKindOTA    DeliveryKind = "ota"
	DeliveryKindNative DeliveryKind = "native"
)

// Valid reports whether k is a supported delivery kind ("ota" or "native").
func (k DeliveryKind) Valid() bool {
	return k == DeliveryKindOTA || k == DeliveryKindNative
}

// FingerprintRecord tracks the latest uploaded native dogfood binary per platform.
type FingerprintRecord struct {
	Platform       Platform  `json:"platform"`
	Fingerprint    string    `json:"fingerprint"`
	BuildNumber    int64     `json:"buildNumber"`
	NativeGitSHA   string    `json:"nativeGitSha"`
	UploadedAt     time.Time `json:"uploadedAt"`
	NativeSequence int64     `json:"nativeSequence"`
}

// PutFingerprintRequest is the validated input to Store.PutFingerprint.
type PutFingerprintRequest struct {
	Platform       Platform
	Fingerprint    string
	BuildNumber    int64
	NativeGitSHA   string
	UploadedAt     *time.Time // nil defaults to store clock
	RawUploadedAt  string     // client-supplied raw string for idempotency matching
	NativeSequence int64
	IdempotencyKey string
}

// PutFingerprintResult summarizes a committed (or deduplicated) fingerprint registration.
type PutFingerprintResult struct {
	Fingerprint   FingerprintRecord
	DeliveryState DeliveryState
	Deduplicated  bool
}

// DeliveryState tracks the latest delivered revision per platform across both
// OTA publishes and native binary registrations.
type DeliveryState struct {
	Platform            Platform     `json:"platform"`
	LastDeliveredGitSHA string       `json:"lastDeliveredGitSha"`
	LastDeliveredKind   DeliveryKind `json:"lastDeliveredKind"`
	DeliverySequence    int64        `json:"deliverySequence"`
	RuntimeVersion      string       `json:"runtimeVersion,omitempty"`
	UpdateID            string       `json:"updateId,omitempty"`
	BuildNumber         int64        `json:"buildNumber,omitempty"`
	UpdatedAt           time.Time    `json:"updatedAt"`
}

// PutDeliveryStateRequest is the validated input to Store.PutDeliveryState.
type PutDeliveryStateRequest struct {
	Platform            Platform
	LastDeliveredGitSHA string
	LastDeliveredKind   DeliveryKind
	DeliverySequence    int64
	RuntimeVersion      string
	UpdateID            string
	BuildNumber         int64
	UpdatedAt           *time.Time // nil defaults to store clock
	RawUpdatedAt        string     // client-supplied raw string for idempotency matching
	IdempotencyKey      string
}

// PutDeliveryStateResult summarizes a committed (or deduplicated) delivery-state update.
type PutDeliveryStateResult struct {
	DeliveryState DeliveryState
	Deduplicated  bool
}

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
	// PublishUpdate commits a verified manifest, its staged assets, and the
	// platform's delivery state atomically. PublishAsset.StagedPath and
	// PublishAsset.Open are valid only until PublishUpdate returns.
	PublishUpdate(ctx context.Context, req PublishRequest) (*PublishResult, error)
	GetFingerprints(ctx context.Context) (map[Platform]FingerprintRecord, error)
	GetFingerprint(ctx context.Context, platform Platform) (*FingerprintRecord, error)
	PutFingerprint(ctx context.Context, req PutFingerprintRequest) (*PutFingerprintResult, error)
	GetDeliveryStates(ctx context.Context) (map[Platform]DeliveryState, error)
	GetDeliveryState(ctx context.Context, platform Platform) (*DeliveryState, error)
	PutDeliveryState(ctx context.Context, req PutDeliveryStateRequest) (*PutDeliveryStateResult, error)
}
