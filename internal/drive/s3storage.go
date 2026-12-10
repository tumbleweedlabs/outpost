package drive

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"path/filepath"
	"strings"

	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/crypto"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

const (
	StorageBackendLocal = "local"
	StorageBackendS3    = "s3"

	s3InstanceRecordID   = "storage_s3"
	s3AccessKeySetting   = "storage.s3.access_key_id"
	s3SecretKeySetting   = "storage.s3.secret_access_key"
	s3WorkspaceAKPurpose = "workspace_s3_access_key_id"
	s3WorkspaceSKPurpose = "workspace_s3_secret_access_key"
	s3InviteAKPurpose    = "invite_s3_access_key_id"
	s3InviteSKPurpose    = "invite_s3_secret_access_key"
)

var (
	ErrReadOnly                = errors.New("drive: storage backend is read-only")
	ErrStorageS3Config         = errors.New("enter valid S3-compatible storage settings and credentials")
	ErrStorageS3Connect        = errors.New("could not connect to S3-compatible storage with those settings")
	ErrInviteStorageCredsGone  = errors.New("invite storage credentials were purged or cannot be decrypted")
)

const (
	s3Legacy = config.S3PermLegacy
	s3Read   = config.S3PermRead
	s3Write  = config.S3PermWrite
	s3Delete = config.S3PermDelete
)

type S3PermissionError string

func (e S3PermissionError) Error() string { return string(e) }
func (e S3PermissionError) Unwrap() error { return ErrStorageS3Connect }

// WorkspaceS3View exposes non-secret S3 setup metadata for Admin configuration.
type WorkspaceS3View = config.WorkspaceS3View

// WorkspaceS3Patch supplies S3-compatible override fields from Admin configuration.
type WorkspaceS3Patch struct {
	Write           *bool   `json:"write,omitempty" doc:"Allow uploads and edits. Read access is required."`
	Delete          *bool   `json:"delete,omitempty" doc:"Allow removals and relocations. Requires write."`
	Endpoint        string  `json:"endpoint" minLength:"1" maxLength:"2048"`
	Region          string  `json:"region,omitempty" maxLength:"128"`
	Bucket          string  `json:"bucket" minLength:"1" maxLength:"255"`
	Prefix          string  `json:"prefix,omitempty" maxLength:"1024"`
	PathStyle       *bool   `json:"path_style,omitempty"`
	AccessKeyID     *string `json:"access_key_id,omitempty" maxLength:"512" writeOnly:"true"`
	SecretAccessKey *string `json:"secret_access_key,omitempty" maxLength:"4096" writeOnly:"true"`
}

// WorkspaceStorageUpdate describes a local, S3, or reset-to-default override request.
type WorkspaceStorageUpdate struct {
	Backend   string
	LocalRoot string
	S3        *WorkspaceS3Patch
}

// WorkspaceCapabilities reports effective Drive backend capabilities for capability discovery.
type WorkspaceCapabilities struct {
	Backend   string
	ReadOnly  bool
	CanDelete bool
}

type s3WorkspaceTarget struct {
	permissions int64
	cfg         config.S3Settings
	prefix      string // Effective Workspace prefix within Bucket (without leading/trailing '/').
	source      config.Source
	locked      bool
}

func (t s3WorkspaceTarget) bindingKey() string {
	return s3BindingKey(t.cfg.Endpoint, t.cfg.Bucket, t.prefix)
}

func (t s3WorkspaceTarget) binding() sqlcgen.GetDriveStorageBindingRow {
	key := "s3:" + t.bindingKey()
	return sqlcgen.GetDriveStorageBindingRow{
		LocalRootConfiguredPath: key,
		LocalRootPath:           key,
		LocalRootInode:          StorageBackendS3,
	}
}

func (t s3WorkspaceTarget) objectKey(rel string) string {
	if t.prefix == "" {
		return rel
	}
	return t.prefix + "/" + rel
}

func (t s3WorkspaceTarget) listPrefix() string {
	if t.prefix == "" {
		return ""
	}
	return t.prefix + "/"
}

func s3BindingKey(endpoint, bucket, prefix string) string {
	return config.S3BucketIdentity(endpoint, bucket) + "\x00" + prefix
}

func s3View(cfg config.S3Settings, effectivePrefix string, permissions int64) *WorkspaceS3View {
	return &WorkspaceS3View{
		Write:              permissions != s3Read,
		Delete:             permissions == s3Legacy || permissions == s3Delete,
		Endpoint:           cfg.Endpoint,
		Region:             cfg.Region,
		Bucket:             cfg.Bucket,
		Prefix:             effectivePrefix,
		PathStyle:          cfg.PathStyle,
		AccessKeyIDSet:     cfg.AccessKeyID != "",
		SecretAccessKeySet: cfg.SecretAccessKey != "",
	}
}

func resolveInstanceS3Credentials(ctx context.Context, cfg *config.Config, cryptoSvc *crypto.Service) (config.S3Settings, error) {
	s3cfg := cfg.StorageS3
	if akSetting, ok := cfg.Setting(s3AccessKeySetting); ok && akSetting.Source == config.SourceDB && s3cfg.AccessKeyID != "" {
		if cryptoSvc == nil {
			return config.S3Settings{}, errors.New("drive: crypto service is required to decrypt S3 credentials")
		}
		plain, err := cryptoSvc.DecryptForInstance(ctx, s3InstanceRecordID, s3AccessKeySetting, s3cfg.AccessKeyID)
		if err != nil {
			return config.S3Settings{}, fmt.Errorf("drive: decrypt Instance S3 access key: %w", err)
		}
		s3cfg.AccessKeyID = string(plain)
	}
	if skSetting, ok := cfg.Setting(s3SecretKeySetting); ok && skSetting.Source == config.SourceDB && s3cfg.SecretAccessKey != "" {
		if cryptoSvc == nil {
			return config.S3Settings{}, errors.New("drive: crypto service is required to decrypt S3 credentials")
		}
		plain, err := cryptoSvc.DecryptForInstance(ctx, s3InstanceRecordID, s3SecretKeySetting, s3cfg.SecretAccessKey)
		if err != nil {
			return config.S3Settings{}, fmt.Errorf("drive: decrypt Instance S3 secret key: %w", err)
		}
		s3cfg.SecretAccessKey = string(plain)
	}
	return s3cfg, nil
}

func decryptWorkspaceS3Row(ctx context.Context, cryptoSvc *crypto.Service, row sqlcgen.WorkspaceS3Override, userID string) (config.S3Settings, error) {
	if cryptoSvc == nil {
		return config.S3Settings{}, errors.New("drive: crypto service is required to decrypt Workspace S3 credentials")
	}
	ak, err := cryptoSvc.DecryptForUser(ctx, userID, row.WorkspaceID, s3WorkspaceAKPurpose, row.AccessKeyIDEnc)
	if err != nil {
		return config.S3Settings{}, fmt.Errorf("drive: decrypt Workspace S3 access key: %w", err)
	}
	sk, err := cryptoSvc.DecryptForUser(ctx, userID, row.WorkspaceID, s3WorkspaceSKPurpose, row.SecretAccessKeyEnc)
	if err != nil {
		return config.S3Settings{}, fmt.Errorf("drive: decrypt Workspace S3 secret key: %w", err)
	}
	return config.S3Settings{
		Endpoint:        row.Endpoint,
		Region:          row.Region,
		Bucket:          row.Bucket,
		Prefix:          row.Prefix,
		PathStyle:       row.PathStyle != 0,
		AccessKeyID:     string(ak),
		SecretAccessKey: string(sk),
	}, nil
}

func (s *Service) newS3Client(cfg config.S3Settings) *s3Client {
	client := newS3Client(cfg, s.s3HTTPClient, s.clock)
	client.logger = s.logger
	return client
}

// resolveS3TargetCached resolves managed overrides and in-memory Workspace caches.
// decided is true when a managed override or cached local/S3 override
// definitively selects the backend; otherwise the caller may fall back to
// SQLite or the Instance default backend.
func (s *Service) resolveS3TargetCached(workspaceID, slug string) (target s3WorkspaceTarget, isS3 bool, decided bool) {
	if managed, managedLocal := s.managedStorage[slug]; managedLocal {
		if managed.Path != "" {
			return s3WorkspaceTarget{}, false, true
		}
		// Empty path in workspace_local_roots locks the Workspace to the Instance default.
		if s.defaultBackend == StorageBackendS3 {
			return s3WorkspaceTarget{
				cfg:    s.defaultS3,
				prefix: config.S3WorkspacePrefix(s.defaultS3.Prefix, slug),
				source: managed.Source,
				locked: true,
			}, true, true
		}
		return s3WorkspaceTarget{}, false, true
	}
	if managed, ok := s.managedS3[slug]; ok {
		return s3WorkspaceTarget{
			cfg:    managed.S3Settings,
			prefix: managed.Prefix,
			source: managed.Source,
			locked: true,
		}, true, true
	}
	if val, ok := s.workspaceS3.Load(workspaceID); ok {
		return val.(s3WorkspaceTarget), true, true
	}
	if val, ok := s.workspaceRoots.Load(workspaceID); ok {
		if dir := val.(localDirectory); dir.path != "" {
			return s3WorkspaceTarget{}, false, true
		}
	}
	return s3WorkspaceTarget{}, false, false
}

func (s *Service) resolveS3Target(workspaceID, slug string) (s3WorkspaceTarget, bool) {
	if target, isS3, decided := s.resolveS3TargetCached(workspaceID, slug); decided {
		return target, isS3
	}
	if s.defaultBackend == StorageBackendS3 {
		return s3WorkspaceTarget{
			cfg:    s.defaultS3,
			prefix: config.S3WorkspacePrefix(s.defaultS3.Prefix, slug),
			source: config.SourceDefault,
		}, true
	}
	return s3WorkspaceTarget{}, false
}

func (s *Service) isS3Workspace(workspaceID, slug string) bool {
	_, ok := s.resolveS3Target(workspaceID, slug)
	return ok
}

// WorkspaceCapabilities reports the active Storage Backend and write support for a Workspace.
func (s *Service) WorkspaceCapabilities(ctx context.Context, workspaceID string) (WorkspaceCapabilities, error) {
	slug, err := s.store.Queries().GetDriveStorageSlug(ctx, workspaceID)
	if errors.Is(err, sql.ErrNoRows) {
		return WorkspaceCapabilities{}, ErrNotFound
	}
	if err != nil {
		return WorkspaceCapabilities{}, err
	}
	if target, ok := s.resolveS3Target(workspaceID, slug); ok {
		verified := s.cachedS3Permissions(target)
		return WorkspaceCapabilities{Backend: StorageBackendS3, ReadOnly: verified&s3VerifiedWrite == 0, CanDelete: verified&s3VerifiedDelete != 0}, nil
	}
	return WorkspaceCapabilities{Backend: StorageBackendLocal, CanDelete: true}, nil
}

// CheckWritable returns ErrReadOnly if the Workspace is currently backed by read-only storage.
func (s *Service) CheckWritable(ctx context.Context, workspaceID string) error {
	target, remote, err := s.resolveS3WorkspaceForRead(ctx, workspaceID)
	if err != nil {
		return err
	}
	if remote && !s.s3Writable(ctx, target) {
		return ErrReadOnly
	}
	return nil
}

// ValidateS3Default verifies that a proposed Instance default S3 configuration does not
// overlap any configured per-Workspace S3 overrides and is reachable.
func (s *Service) ValidateS3Default(ctx context.Context, q *sqlcgen.Queries, proposed config.S3Settings, verifyConnect bool) error {
	usersPrefix := config.S3UsersPrefix(proposed.Prefix)
	for _, managed := range s.managedS3 {
		if config.S3LocationsOverlap(proposed.Endpoint, proposed.Bucket, usersPrefix, managed.Endpoint, managed.Bucket, managed.Prefix) {
			return ErrStorageOverlap
		}
	}
	rows, err := q.ListWorkspaceS3Overrides(ctx)
	if err != nil {
		return err
	}
	for _, row := range rows {
		if _, managedLocal := s.managedStorage[row.StorageSlug]; managedLocal {
			continue
		}
		if _, managedS3 := s.managedS3[row.StorageSlug]; managedS3 {
			continue
		}
		if config.S3LocationsOverlap(proposed.Endpoint, proposed.Bucket, usersPrefix, row.Endpoint, row.Bucket, row.Prefix) {
			return ErrStorageOverlap
		}
	}
	inviteRows, err := s.listActiveInviteS3Assignments(ctx, q)
	if err != nil {
		return err
	}
	if err := checkInviteS3Overlap(proposed.Endpoint, proposed.Bucket, usersPrefix, "", inviteRows); err != nil {
		return err
	}
	if verifyConnect {
		listPrefix := usersPrefix + "/"
		if err := s.newS3Client(proposed).CheckAccess(ctx, listPrefix); err != nil {
			return fmt.Errorf("%w: %v", ErrStorageS3Connect, err)
		}
	}
	return nil
}

func (s *Service) checkS3Overlap(proposed config.S3Settings, workspaceID string, pendingDefault *config.S3Settings, rows []sqlcgen.ListWorkspaceS3OverridesRow) error {
	if s.defaultBackend == StorageBackendS3 {
		if config.S3LocationsOverlap(proposed.Endpoint, proposed.Bucket, proposed.Prefix,
			s.defaultS3.Endpoint, s.defaultS3.Bucket, config.S3UsersPrefix(s.defaultS3.Prefix)) {
			return ErrStorageOverlap
		}
	}
	if pendingDefault != nil && pendingDefault.Endpoint != "" && pendingDefault.Bucket != "" {
		if config.S3LocationsOverlap(proposed.Endpoint, proposed.Bucket, proposed.Prefix,
			pendingDefault.Endpoint, pendingDefault.Bucket, config.S3UsersPrefix(pendingDefault.Prefix)) {
			return ErrStorageOverlap
		}
	}
	for _, managed := range s.managedS3 {
		if config.S3LocationsOverlap(proposed.Endpoint, proposed.Bucket, proposed.Prefix, managed.Endpoint, managed.Bucket, managed.Prefix) {
			return ErrStorageOverlap
		}
	}
	for _, row := range rows {
		if row.WorkspaceID == workspaceID {
			continue
		}
		if _, managedLocal := s.managedStorage[row.StorageSlug]; managedLocal {
			continue
		}
		if _, managedS3 := s.managedS3[row.StorageSlug]; managedS3 {
			continue
		}
		if config.S3LocationsOverlap(proposed.Endpoint, proposed.Bucket, proposed.Prefix, row.Endpoint, row.Bucket, row.Prefix) {
			return ErrStorageOverlap
		}
	}
	return nil
}

func (s *Service) listActiveInviteS3Assignments(ctx context.Context, q *sqlcgen.Queries) ([]sqlcgen.ListActiveInviteS3StorageAssignmentsRow, error) {
	rows, err := q.ListActiveInviteS3StorageAssignments(ctx, db.FormatTime(s.clock.Now()))
	if err != nil {
		if strings.Contains(err.Error(), "no such table: invite_storage_assignments") {
			return nil, nil
		}
		return nil, err
	}
	return rows, nil
}

func checkInviteS3Overlap(endpoint, bucket, prefix, excludeInviteID string, rows []sqlcgen.ListActiveInviteS3StorageAssignmentsRow) error {
	for _, row := range rows {
		if excludeInviteID != "" && row.InviteID == excludeInviteID {
			continue
		}
		if config.S3LocationsOverlap(endpoint, bucket, prefix, row.S3Endpoint, row.S3Bucket, row.S3Prefix) {
			return ErrStorageOverlap
		}
	}
	return nil
}

func (s *Service) checkWorkspaceS3ConflictOnInit(ctx context.Context) error {
	// Verify all managed S3 overrides against Instance default S3 and each other.
	seen := make([]config.S3Settings, 0, len(s.managedS3))
	for slug, managed := range s.managedS3 {
		if err := checkSlug(slug); err != nil {
			return fmt.Errorf("Workspace S3 config: invalid storage slug %q", slug)
		}
		if s.defaultBackend == StorageBackendS3 {
			if config.S3LocationsOverlap(managed.Endpoint, managed.Bucket, managed.Prefix,
				s.defaultS3.Endpoint, s.defaultS3.Bucket, config.S3UsersPrefix(s.defaultS3.Prefix)) {
				return fmt.Errorf("Workspace storage for slug %q: %w", slug, ErrStorageOverlap)
			}
		}
		for _, prev := range seen {
			if config.S3LocationsOverlap(managed.Endpoint, managed.Bucket, managed.Prefix, prev.Endpoint, prev.Bucket, prev.Prefix) {
				return fmt.Errorf("Workspace storage for slug %q: %w", slug, ErrStorageOverlap)
			}
		}
		seen = append(seen, managed.S3Settings)
	}
	// Load DB-backed S3 overrides, check overlaps, and decrypt credentials.
	rows, err := s.store.Queries().ListWorkspaceS3Overrides(ctx)
	if err != nil {
		// Allow pre-migration upgrade fixtures running an older schema to boot
		// when no S3 configuration is active.
		if s.defaultBackend == StorageBackendLocal && len(s.managedS3) == 0 && (strings.Contains(err.Error(), "no such table: workspace_s3_overrides") ||
			strings.Contains(err.Error(), "no such column: w.permissions")) {
			return nil
		}
		return err
	}
	for _, row := range rows {
		if _, managedLocal := s.managedStorage[row.StorageSlug]; managedLocal {
			continue
		}
		if _, managedS3 := s.managedS3[row.StorageSlug]; managedS3 {
			continue
		}
		cfg, err := decryptWorkspaceS3Row(ctx, s.crypto, sqlcgen.WorkspaceS3Override{
			WorkspaceID:        row.WorkspaceID,
			Endpoint:           row.Endpoint,
			Region:             row.Region,
			Bucket:             row.Bucket,
			Prefix:             row.Prefix,
			PathStyle:          row.PathStyle,
			AccessKeyIDEnc:     row.AccessKeyIDEnc,
			SecretAccessKeyEnc: row.SecretAccessKeyEnc,
			UpdatedAt:          row.UpdatedAt,
		}, row.UserID)
		if err != nil {
			return fmt.Errorf("Workspace S3 storage for slug %q: %w", row.StorageSlug, err)
		}
		if err := s.checkS3Overlap(cfg, row.WorkspaceID, nil, rows); err != nil {
			return fmt.Errorf("Workspace storage for slug %q: %w", row.StorageSlug, err)
		}
		s.workspaceS3.Store(row.WorkspaceID, s3WorkspaceTarget{
			cfg:         cfg,
			permissions: row.Permissions,
			prefix:      cfg.Prefix,
			source:      config.SourceDB,
		})
	}
	return nil
}

func normalizeWorkspaceStorageMode(update WorkspaceStorageUpdate) (string, error) {
	mode := strings.ToLower(strings.TrimSpace(update.Backend))
	if mode == "" {
		switch {
		case update.S3 != nil && update.LocalRoot != "":
			return "", ErrStorageS3Config
		case update.S3 != nil:
			mode = StorageBackendS3
		case update.LocalRoot != "":
			mode = StorageBackendLocal
		default:
			mode = "default"
		}
	}
	switch mode {
	case "default":
		if update.LocalRoot != "" || update.S3 != nil {
			return "", ErrStorageS3Config
		}
		return "default", nil
	case StorageBackendLocal:
		if update.S3 != nil || update.LocalRoot == "" {
			return "", ErrStoragePath
		}
		return StorageBackendLocal, nil
	case StorageBackendS3:
		if update.S3 == nil || update.LocalRoot != "" {
			return "", ErrStorageS3Config
		}
		return StorageBackendS3, nil
	default:
		return "", ErrStorageS3Config
	}
}

func resolveS3Permissions(base int64, writePtr, deletePtr *bool) (int64, error) {
	permissions := base
	if writePtr != nil || deletePtr != nil {
		write := permissions != s3Read
		remove := permissions == s3Legacy || permissions == s3Delete
		if writePtr != nil {
			write = *writePtr
			remove = write && remove
		}
		if deletePtr != nil {
			remove = *deletePtr
		}
		switch {
		case remove && !write:
			return 0, fmt.Errorf("%w: Delete requires Write", ErrStorageS3Config)
		case remove:
			permissions = s3Delete
		case write:
			permissions = s3Write
		default:
			permissions = s3Read
		}
	}
	return permissions, nil
}

// PrepareNewWorkspaceStorage validates a proposed initial Workspace storage
// override and runs local directory checks or the live 15s ADR-0021 S3 probe
// strictly outside WriteTx. Returns (nil, nil) when the request selects the
// Instance default storage.
func (s *Service) PrepareNewWorkspaceStorage(
	ctx context.Context,
	update WorkspaceStorageUpdate,
	nextDefaultLocal string,
	pendingS3 *config.S3Settings,
) (*PreparedWorkspaceStorage, error) {
	mode, err := normalizeWorkspaceStorageMode(update)
	if err != nil {
		return nil, err
	}
	switch mode {
	case "default":
		return nil, nil
	case StorageBackendLocal:
		dir, err := validateLocalDirectory(update.LocalRoot)
		if err != nil {
			return nil, err
		}
		rows, err := s.store.Queries().ListWorkspaceStorageOverrides(ctx)
		if err != nil {
			return nil, err
		}
		if err := s.checkStorageOverlap(dir, "", nextDefaultLocal, rows); err != nil {
			return nil, err
		}
		inviteRows, err := s.listActiveInviteLocalAssignments(ctx, s.store.Queries())
		if err != nil {
			return nil, err
		}
		if err := checkInviteLocalOverlap(dir, "", inviteRows); err != nil {
			return nil, err
		}
		return &PreparedWorkspaceStorage{mode: StorageBackendLocal, localDir: dir, verified: true}, nil
	case StorageBackendS3:
		if s.crypto == nil {
			return nil, ErrUnavailable
		}
		if err := s.crypto.EnsureInstanceDEK(ctx); err != nil {
			return nil, err
		}
		patch := *update.S3
		pathStyle := true
		if patch.PathStyle != nil {
			pathStyle = *patch.PathStyle
		}
		proposed := config.S3Settings{
			Endpoint:  patch.Endpoint,
			Region:    patch.Region,
			Bucket:    patch.Bucket,
			Prefix:    patch.Prefix,
			PathStyle: pathStyle,
		}
		if patch.AccessKeyID != nil {
			proposed.AccessKeyID = *patch.AccessKeyID
		}
		if patch.SecretAccessKey != nil {
			proposed.SecretAccessKey = *patch.SecretAccessKey
		}
		validated, err := config.ValidateS3Settings(proposed, true)
		if err != nil {
			return nil, fmt.Errorf("%w: %v", ErrStorageS3Config, err)
		}
		permissions, err := resolveS3Permissions(s3Read, patch.Write, patch.Delete)
		if err != nil {
			return nil, err
		}
		// Check prefix overlap before making any outbound S3 network request.
		s3RowsPre, err := s.store.Queries().ListWorkspaceS3Overrides(ctx)
		if err != nil {
			return nil, err
		}
		if err := s.checkS3Overlap(validated, "", pendingS3, s3RowsPre); err != nil {
			return nil, err
		}
		inviteS3Rows, err := s.listActiveInviteS3Assignments(ctx, s.store.Queries())
		if err != nil {
			return nil, err
		}
		if err := checkInviteS3Overlap(validated.Endpoint, validated.Bucket, validated.Prefix, "", inviteS3Rows); err != nil {
			return nil, err
		}
		target := s3WorkspaceTarget{
			cfg:         validated,
			prefix:      validated.Prefix,
			source:      config.SourceDB,
			permissions: permissions,
		}
		if err := s.verifyS3Assignment(ctx, target); err != nil {
			return nil, err
		}
		return &PreparedWorkspaceStorage{mode: StorageBackendS3, s3Target: target, verified: true}, nil
	default:
		return nil, ErrStorageS3Config
	}
}

// PrepareInviteRenewalStorage prepares an existing invite's storage assignment
// for renewal (strictly outside WriteTx). When reverify is true (expired invite
// renewal or invite redemption), it re-runs full local directory checks or live
// ADR-0021 S3 verification against the stored permissions.
func (s *Service) PrepareInviteRenewalStorage(
	ctx context.Context,
	row sqlcgen.InviteStorageAssignment,
	reverify bool,
	nextDefaultLocal string,
	pendingS3 *config.S3Settings,
) (*PreparedWorkspaceStorage, error) {
	switch row.Backend {
	case StorageBackendLocal:
		var dir localDirectory
		var err error
		if reverify {
			dir, err = validateLocalDirectory(row.LocalRoot)
			if err != nil {
				return nil, err
			}
		} else {
			if row.LocalRoot == "" || !filepath.IsAbs(row.LocalRoot) || strings.ContainsRune(row.LocalRoot, 0) {
				return nil, ErrStoragePath
			}
			dir, _ = inspectDirectory(row.LocalRoot)
			// Keep the saved path unchanged on pending renew so a post-creation
			// symlink swap cannot silently retarget the invite without verification.
			dir.configuredPath = row.LocalRoot
		}
		wsRows, err := s.store.Queries().ListWorkspaceStorageOverrides(ctx)
		if err != nil {
			return nil, err
		}
		if err := s.checkStorageOverlap(dir, "", nextDefaultLocal, wsRows); err != nil {
			return nil, err
		}
		inviteRows, err := s.listActiveInviteLocalAssignments(ctx, s.store.Queries())
		if err != nil {
			return nil, err
		}
		if err := checkInviteLocalOverlap(dir, row.InviteID, inviteRows); err != nil {
			return nil, err
		}
		return &PreparedWorkspaceStorage{
			mode:            StorageBackendLocal,
			localDir:        dir,
			excludeInviteID: row.InviteID,
			verified:        reverify,
		}, nil
	case StorageBackendS3:
		if s.crypto == nil {
			return nil, ErrUnavailable
		}
		if err := s.crypto.EnsureInstanceDEK(ctx); err != nil {
			return nil, err
		}
		if len(row.S3AccessKeyIDEnc) == 0 || len(row.S3SecretAccessKeyEnc) == 0 {
			return nil, ErrInviteStorageCredsGone
		}
		ak, err := s.crypto.DecryptForInstance(ctx, row.InviteID, s3InviteAKPurpose, string(row.S3AccessKeyIDEnc))
		if err != nil {
			return nil, fmt.Errorf("%w: %v", ErrInviteStorageCredsGone, err)
		}
		defer clear(ak)
		sk, err := s.crypto.DecryptForInstance(ctx, row.InviteID, s3InviteSKPurpose, string(row.S3SecretAccessKeyEnc))
		if err != nil {
			return nil, fmt.Errorf("%w: %v", ErrInviteStorageCredsGone, err)
		}
		defer clear(sk)
		proposed := config.S3Settings{
			Endpoint:        row.S3Endpoint,
			Region:          row.S3Region,
			Bucket:          row.S3Bucket,
			Prefix:          row.S3Prefix,
			PathStyle:       row.S3PathStyle != 0,
			AccessKeyID:     string(ak),
			SecretAccessKey: string(sk),
		}
		validated, err := config.ValidateS3Settings(proposed, true)
		if err != nil {
			return nil, fmt.Errorf("%w: %v", ErrStorageS3Config, err)
		}
		s3RowsPre, err := s.store.Queries().ListWorkspaceS3Overrides(ctx)
		if err != nil {
			return nil, err
		}
		if err := s.checkS3Overlap(validated, "", pendingS3, s3RowsPre); err != nil {
			return nil, err
		}
		inviteS3Rows, err := s.listActiveInviteS3Assignments(ctx, s.store.Queries())
		if err != nil {
			return nil, err
		}
		if err := checkInviteS3Overlap(validated.Endpoint, validated.Bucket, validated.Prefix, row.InviteID, inviteS3Rows); err != nil {
			return nil, err
		}
		target := s3WorkspaceTarget{
			cfg:         validated,
			prefix:      validated.Prefix,
			source:      config.SourceDB,
			permissions: row.S3Permissions,
		}
		if reverify {
			if err := s.verifyS3Assignment(ctx, target); err != nil {
				return nil, err
			}
		}
		return &PreparedWorkspaceStorage{
			mode:            StorageBackendS3,
			s3Target:        target,
			excludeInviteID: row.InviteID,
			verified:        reverify,
		}, nil
	default:
		return nil, ErrStorageS3Config
	}
}

// PrepareInviteRedemptionStorage re-verifies a stored invite storage assignment
// (ADR-0021) strictly outside WriteTx before redeeming the invite.
func (s *Service) PrepareInviteRedemptionStorage(
	ctx context.Context,
	row sqlcgen.InviteStorageAssignment,
	nextDefaultLocal string,
	pendingS3 *config.S3Settings,
) (*PreparedWorkspaceStorage, error) {
	return s.PrepareInviteRenewalStorage(ctx, row, true, nextDefaultLocal, pendingS3)
}

// PersistInviteStorageTx re-checks 4-path overlap atomically inside WriteTx
// and writes the invite's storage assignment (encrypting S3 credentials under
// the Instance DEK bound to inviteID). Callers must hold settingsMu and
// WithGlobalStorageLock across WriteTx.
func (s *Service) PersistInviteStorageTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	inviteID string,
	prepared *PreparedWorkspaceStorage,
	nextDefaultLocal string,
	pendingS3 *config.S3Settings,
) (config.InviteStorageView, error) {
	if prepared == nil || prepared.mode == "" || prepared.mode == "default" {
		return config.InviteStorageView{Backend: "default"}, nil
	}
	nowUnix := s.clock.Now().UTC().Unix()
	switch prepared.mode {
	case StorageBackendLocal:
		dir := prepared.localDir
		wsRows, err := q.ListWorkspaceStorageOverrides(ctx)
		if err != nil {
			return config.InviteStorageView{}, err
		}
		if err := s.checkStorageOverlap(dir, "", nextDefaultLocal, wsRows); err != nil {
			return config.InviteStorageView{}, err
		}
		inviteRows, err := s.listActiveInviteLocalAssignments(ctx, q)
		if err != nil {
			return config.InviteStorageView{}, err
		}
		if err := checkInviteLocalOverlap(dir, prepared.excludeInviteID, inviteRows); err != nil {
			return config.InviteStorageView{}, err
		}
		savedPath := dir.configuredPath
		if savedPath == "" {
			savedPath = dir.path
		}
		if err := q.UpsertInviteStorageAssignment(ctx, sqlcgen.UpsertInviteStorageAssignmentParams{
			InviteID:  inviteID,
			Backend:   StorageBackendLocal,
			LocalRoot: savedPath,
			UpdatedAt: nowUnix,
		}); err != nil {
			return config.InviteStorageView{}, err
		}
		view := prepared.StorageView()
		view.LocalRoot = savedPath
		return view, nil
	case StorageBackendS3:
		if s.crypto == nil {
			return config.InviteStorageView{}, ErrUnavailable
		}
		target := prepared.s3Target
		wsS3Rows, err := q.ListWorkspaceS3Overrides(ctx)
		if err != nil {
			return config.InviteStorageView{}, err
		}
		if err := s.checkS3Overlap(target.cfg, "", pendingS3, wsS3Rows); err != nil {
			return config.InviteStorageView{}, err
		}
		inviteS3Rows, err := s.listActiveInviteS3Assignments(ctx, q)
		if err != nil {
			return config.InviteStorageView{}, err
		}
		if err := checkInviteS3Overlap(target.cfg.Endpoint, target.cfg.Bucket, target.cfg.Prefix, prepared.excludeInviteID, inviteS3Rows); err != nil {
			return config.InviteStorageView{}, err
		}
		akEnc, err := s.crypto.EncryptForInstance(ctx, inviteID, s3InviteAKPurpose, []byte(target.cfg.AccessKeyID))
		if err != nil {
			return config.InviteStorageView{}, err
		}
		skEnc, err := s.crypto.EncryptForInstance(ctx, inviteID, s3InviteSKPurpose, []byte(target.cfg.SecretAccessKey))
		if err != nil {
			return config.InviteStorageView{}, err
		}
		psInt := int64(0)
		if target.cfg.PathStyle {
			psInt = 1
		}
		if err := q.UpsertInviteStorageAssignment(ctx, sqlcgen.UpsertInviteStorageAssignmentParams{
			InviteID:             inviteID,
			Backend:              StorageBackendS3,
			S3Endpoint:           target.cfg.Endpoint,
			S3Region:             target.cfg.Region,
			S3Bucket:             target.cfg.Bucket,
			S3Prefix:             target.cfg.Prefix,
			S3PathStyle:          psInt,
			S3Permissions:        target.permissions,
			S3AccessKeyIDEnc:     []byte(akEnc),
			S3SecretAccessKeyEnc: []byte(skEnc),
			UpdatedAt:            nowUnix,
		}); err != nil {
			return config.InviteStorageView{}, err
		}
		return prepared.StorageView(), nil
	default:
		return config.InviteStorageView{}, ErrStorageS3Config
	}
}

func (s *Service) loadWorkspaceS3OverrideFromDB(ctx context.Context, workspaceID string) (s3WorkspaceTarget, bool, error) {
	if _, err := s.store.Queries().GetWorkspaceS3Override(ctx, workspaceID); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return s3WorkspaceTarget{}, false, nil
		}
		if s.defaultBackend == StorageBackendLocal && len(s.managedS3) == 0 &&
			(strings.Contains(err.Error(), "no such table: workspace_s3_overrides") ||
				strings.Contains(err.Error(), "no such column: w.permissions")) {
			return s3WorkspaceTarget{}, false, nil
		}
		return s3WorkspaceTarget{}, false, err
	}

	s.storageUpdates.Lock()
	defer s.storageUpdates.Unlock()

	if val, ok := s.workspaceS3.Load(workspaceID); ok {
		return val.(s3WorkspaceTarget), true, nil
	}
	if val, ok := s.workspaceRoots.Load(workspaceID); ok {
		if dir := val.(localDirectory); dir.path != "" {
			return s3WorkspaceTarget{}, false, nil
		}
	}
	row, err := s.store.Queries().GetWorkspaceS3Override(ctx, workspaceID)
	if errors.Is(err, sql.ErrNoRows) {
		return s3WorkspaceTarget{}, false, nil
	}
	if err != nil {
		return s3WorkspaceTarget{}, false, err
	}
	cfg, err := decryptWorkspaceS3Row(ctx, s.crypto, sqlcgen.WorkspaceS3Override{
		WorkspaceID:        row.WorkspaceID,
		Endpoint:           row.Endpoint,
		Region:             row.Region,
		Bucket:             row.Bucket,
		Prefix:             row.Prefix,
		PathStyle:          row.PathStyle,
		AccessKeyIDEnc:     row.AccessKeyIDEnc,
		SecretAccessKeyEnc: row.SecretAccessKeyEnc,
		UpdatedAt:          row.UpdatedAt,
	}, row.UserID)
	if err != nil {
		return s3WorkspaceTarget{}, false, err
	}
	target := s3WorkspaceTarget{
		cfg:         cfg,
		permissions: row.Permissions,
		prefix:      cfg.Prefix,
		source:      config.SourceDB,
	}
	s.workspaceS3.Store(workspaceID, target)
	return target, true, nil
}

// UpdateWorkspaceStorageV2 changes a Workspace's Storage Backend override (local, S3, or Instance default).
func (s *Service) UpdateWorkspaceStorageV2(
	ctx context.Context,
	workspaceID string,
	update WorkspaceStorageUpdate,
	nextDefaultLocal string,
	nextDefaultS3 *config.S3Settings,
	authorize func(context.Context, *sqlcgen.Queries) error,
) (WorkspaceStorage, error) {
	mode, err := normalizeWorkspaceStorageMode(update)
	if err != nil {
		return WorkspaceStorage{}, err
	}
	switch mode {
	case "default":
		return s.updateWorkspaceStorageToLocalOrDefault(ctx, workspaceID, "", nextDefaultLocal, authorize)
	case StorageBackendLocal:
		return s.updateWorkspaceStorageToLocalOrDefault(ctx, workspaceID, update.LocalRoot, nextDefaultLocal, authorize)
	case StorageBackendS3:
		return s.updateWorkspaceStorageToS3(ctx, workspaceID, *update.S3, nextDefaultS3, authorize)
	default:
		return WorkspaceStorage{}, ErrStorageS3Config
	}
}

func (s *Service) updateWorkspaceStorageToS3(
	ctx context.Context,
	workspaceID string,
	patch WorkspaceS3Patch,
	nextDefaultS3 *config.S3Settings,
	authorize func(context.Context, *sqlcgen.Queries) error,
) (WorkspaceStorage, error) {
	unlock := s.lockWorkspace(workspaceID)
	defer unlock()
	if err := s.RequireIdleS3StorageTx(ctx, s.store.Queries(), workspaceID); err != nil {
		return WorkspaceStorage{}, err
	}
	s.storageUpdates.Lock()
	defer s.storageUpdates.Unlock()

	if s.crypto == nil {
		return WorkspaceStorage{}, ErrUnavailable
	}
	q := s.store.Queries()
	wsRow, err := q.GetWorkspaceStorage(ctx, workspaceID)
	if errors.Is(err, sql.ErrNoRows) {
		return WorkspaceStorage{}, ErrNotFound
	}
	if err != nil {
		return WorkspaceStorage{}, err
	}
	if _, locked := s.managedStorage[wsRow.StorageSlug]; locked {
		return WorkspaceStorage{}, config.ErrSettingLocked
	}
	if _, locked := s.managedS3[wsRow.StorageSlug]; locked {
		return WorkspaceStorage{}, config.ErrSettingLocked
	}

	var existingS3 *config.S3Settings
	if existingRow, err := q.GetWorkspaceS3Override(ctx, workspaceID); err == nil {
		dec, derr := decryptWorkspaceS3Row(ctx, s.crypto, sqlcgen.WorkspaceS3Override{
			WorkspaceID:        existingRow.WorkspaceID,
			Endpoint:           existingRow.Endpoint,
			Region:             existingRow.Region,
			Bucket:             existingRow.Bucket,
			Prefix:             existingRow.Prefix,
			PathStyle:          existingRow.PathStyle,
			AccessKeyIDEnc:     existingRow.AccessKeyIDEnc,
			SecretAccessKeyEnc: existingRow.SecretAccessKeyEnc,
			UpdatedAt:          existingRow.UpdatedAt,
		}, wsRow.UserID)
		if derr == nil {
			existingS3 = &dec
		}
	} else if !errors.Is(err, sql.ErrNoRows) {
		return WorkspaceStorage{}, err
	}

	pathStyle := true
	if patch.PathStyle != nil {
		pathStyle = *patch.PathStyle
	} else if existingS3 != nil {
		pathStyle = existingS3.PathStyle
	}
	proposed := config.S3Settings{
		Endpoint:  patch.Endpoint,
		Region:    patch.Region,
		Bucket:    patch.Bucket,
		Prefix:    patch.Prefix,
		PathStyle: pathStyle,
	}
	// Validate endpoint/bucket/prefix/region first to compare canonical identity.
	prelim, err := config.ValidateS3Settings(proposed, false)
	if err != nil {
		return WorkspaceStorage{}, fmt.Errorf("%w: %v", ErrStorageS3Config, err)
	}
	sameTarget := existingS3 != nil && existingS3.SameCredentialTarget(prelim)
	if patch.AccessKeyID != nil {
		prelim.AccessKeyID = *patch.AccessKeyID
	} else if sameTarget {
		prelim.AccessKeyID = existingS3.AccessKeyID
	}
	if patch.SecretAccessKey != nil {
		prelim.SecretAccessKey = *patch.SecretAccessKey
	} else if sameTarget {
		prelim.SecretAccessKey = existingS3.SecretAccessKey
	}
	validated, err := config.ValidateS3Settings(prelim, true)
	if err != nil {
		return WorkspaceStorage{}, fmt.Errorf("%w: %v", ErrStorageS3Config, err)
	}
	// Check prefix overlap before making any outbound S3 network request.
	s3RowsPre, err := q.ListWorkspaceS3Overrides(ctx)
	if err != nil {
		return WorkspaceStorage{}, err
	}
	if err := s.checkS3Overlap(validated, workspaceID, nextDefaultS3, s3RowsPre); err != nil {
		return WorkspaceStorage{}, err
	}
	inviteS3Pre, err := s.listActiveInviteS3Assignments(ctx, q)
	if err != nil {
		return WorkspaceStorage{}, err
	}
	if err := checkInviteS3Overlap(validated.Endpoint, validated.Bucket, validated.Prefix, "", inviteS3Pre); err != nil {
		return WorkspaceStorage{}, err
	}

	basePermissions := s3Read
	if existing, ok := s.workspaceS3.Load(workspaceID); ok {
		basePermissions = existing.(s3WorkspaceTarget).permissions
	}
	permissions, err := resolveS3Permissions(basePermissions, patch.Write, patch.Delete)
	if err != nil {
		return WorkspaceStorage{}, err
	}
	target := s3WorkspaceTarget{cfg: validated, prefix: validated.Prefix, source: config.SourceDB, permissions: permissions}
	if err := s.verifyS3Assignment(ctx, target); err != nil {
		return WorkspaceStorage{}, err
	}

	akEnc, err := s.crypto.EncryptWithExistingUserDEK(ctx, wsRow.UserID, workspaceID, s3WorkspaceAKPurpose, []byte(validated.AccessKeyID))
	if err != nil {
		return WorkspaceStorage{}, err
	}
	skEnc, err := s.crypto.EncryptWithExistingUserDEK(ctx, wsRow.UserID, workspaceID, s3WorkspaceSKPurpose, []byte(validated.SecretAccessKey))
	if err != nil {
		return WorkspaceStorage{}, err
	}

	var queueScan bool
	var change wsync.Change
	err = s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := authorize(ctx, q); err != nil {
			return err
		}
		row, err := q.GetWorkspaceStorage(ctx, workspaceID)
		if errors.Is(err, sql.ErrNoRows) {
			return ErrNotFound
		}
		if err != nil {
			return err
		}
		if _, locked := s.managedStorage[row.StorageSlug]; locked {
			return config.ErrSettingLocked
		}
		if _, locked := s.managedS3[row.StorageSlug]; locked {
			return config.ErrSettingLocked
		}
		s3Rows, err := q.ListWorkspaceS3Overrides(ctx)
		if err != nil {
			return err
		}
		if err := s.checkS3Overlap(validated, workspaceID, nextDefaultS3, s3Rows); err != nil {
			return err
		}
		inviteS3Rows, err := s.listActiveInviteS3Assignments(ctx, q)
		if err != nil {
			return err
		}
		if err := checkInviteS3Overlap(validated.Endpoint, validated.Bucket, validated.Prefix, "", inviteS3Rows); err != nil {
			return err
		}
		queueScan = s.markIndexing(workspaceID)
		indexed, err := q.GetDriveStorageBinding(ctx, workspaceID)
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return err
		}
		newBinding := target.binding()
		if err != nil || !sameStorageDirectory(indexed, newBinding) {
			if err := s.invalidateReboundIndexTx(ctx, q, workspaceID); err != nil {
				return err
			}
			if err := rememberStorageBinding(ctx, q, workspaceID, newBinding); err != nil {
				return err
			}
		}
		if err := q.SetWorkspaceStorageOverride(ctx, sqlcgen.SetWorkspaceStorageOverrideParams{
			ID: workspaceID, LocalRootOverride: "",
		}); err != nil {
			return err
		}
		psInt := int64(0)
		if validated.PathStyle {
			psInt = 1
		}
		if err := q.UpsertWorkspaceS3Override(ctx, sqlcgen.UpsertWorkspaceS3OverrideParams{
			WorkspaceID:        workspaceID,
			Permissions:        permissions,
			Endpoint:           validated.Endpoint,
			Region:             validated.Region,
			Bucket:             validated.Bucket,
			Prefix:             validated.Prefix,
			PathStyle:          psInt,
			AccessKeyIDEnc:     akEnc,
			SecretAccessKeyEnc: skEnc,
			UpdatedAt:          db.FormatTime(s.clock.Now()),
		}); err != nil {
			return err
		}
		change, err = s.appendStorageChange(ctx, q, workspaceID)
		return err
	})
	if err != nil {
		if queueScan {
			s.finishIndexing(workspaceID)
		}
		return WorkspaceStorage{}, err
	}
	s.workspaceRoots.Delete(workspaceID)
	s.workspaceS3.Store(workspaceID, target)
	if queueScan {
		s.startBackgroundScan([]sqlcgen.ListDriveWorkspacesRow{{WorkspaceID: workspaceID, StorageSlug: wsRow.StorageSlug}}, false)
	}
	s.sync.NotifyChange(change)
	return s.storageViewForWorkspace(workspaceID, wsRow.StorageSlug, "", &target), nil
}
