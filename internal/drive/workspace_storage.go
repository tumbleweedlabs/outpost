package drive

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"io/fs"
	"maps"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"syscall"

	"golang.org/x/sys/unix"

	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

var (
	ErrStorageOverlap = errors.New("choose a directory that does not overlap another Workspace or Instance storage")
	ErrStoragePath    = errors.New("enter an absolute path to an existing directory Outpost can read and write")
)

// WorkspaceStorage describes setup only. It contains no listing or file metadata.
type WorkspaceStorage struct {
	VerifiedWrite  bool             `json:"verified_write"`
	VerifiedDelete bool             `json:"verified_delete"`
	StorageSlug    string           `json:"storage_slug"`
	Backend        string           `json:"backend" enum:"local,s3" doc:"Effective Storage Backend for this Workspace."`
	DefaultBackend string           `json:"default_backend" enum:"local,s3" doc:"Instance default Storage Backend."`
	DefaultPath    string           `json:"default_path"`
	DefaultS3      *WorkspaceS3View `json:"default_s3,omitempty"`
	LocalRoot      string           `json:"local_root" doc:"Override path. Empty uses the Instance default or an S3 override."`
	S3             *WorkspaceS3View `json:"s3,omitempty" doc:"S3 override configuration when overridden to S3."`
	Source         config.Source    `json:"source" enum:"default,db,toml,env"`
	Locked         bool             `json:"locked"`
}

type localDirectory struct {
	configuredPath string
	path           string
	info           fs.FileInfo
}

func inspectDirectory(path string) (localDirectory, error) {
	if path == "" {
		return localDirectory{}, nil
	}
	canonical, err := filepath.EvalSymlinks(path)
	if err != nil {
		return localDirectory{configuredPath: path, path: filepath.Clean(path)}, err
	}
	info, err := os.Stat(canonical)
	if err != nil || !info.IsDir() {
		return localDirectory{configuredPath: path, path: canonical}, ErrStoragePath
	}
	return localDirectory{configuredPath: path, path: canonical, info: info}, nil
}

func (d localDirectory) binding() sqlcgen.GetDriveStorageBindingRow {
	binding := sqlcgen.GetDriveStorageBindingRow{
		LocalRootConfiguredPath: d.configuredPath,
		LocalRootPath:           d.path,
	}
	if d.info != nil {
		// Mounts can receive a different device number at each boot.
		// Remember the canonical path and root inode across restarts.
		stat := d.info.Sys().(*syscall.Stat_t)
		binding.LocalRootInode = strconv.FormatUint(uint64(stat.Ino), 10)
	}
	return binding
}

func sameStorageDirectory(a, b sqlcgen.GetDriveStorageBindingRow) bool {
	return a.LocalRootPath == b.LocalRootPath && a.LocalRootInode == b.LocalRootInode
}

func isS3Binding(b sqlcgen.GetDriveStorageBindingRow) bool {
	return b.LocalRootInode == StorageBackendS3
}

func rememberStorageBinding(ctx context.Context, q *sqlcgen.Queries, workspaceID string, binding sqlcgen.GetDriveStorageBindingRow) error {
	return q.RememberDriveStorageBinding(ctx, sqlcgen.RememberDriveStorageBindingParams{
		WorkspaceID:             workspaceID,
		LocalRootConfiguredPath: binding.LocalRootConfiguredPath,
		LocalRootPath:           binding.LocalRootPath,
		LocalRootInode:          binding.LocalRootInode,
	})
}

func (d localDirectory) open() (*os.Root, error) {
	if d.info == nil {
		return nil, ErrUnavailable
	}
	root, err := os.OpenRoot(d.path)
	if err != nil {
		return nil, ErrUnavailable
	}
	info, err := root.Stat(".")
	if err != nil || !os.SameFile(d.info, info) {
		root.Close()
		return nil, ErrUnavailable
	}
	return root, nil
}

func directoriesOverlap(a, b localDirectory) bool {
	return a.path != "" && b.path != "" && (directoryContains(a, b) || directoryContains(b, a))
}

func directoryContains(parent, child localDirectory) bool {
	if rel, err := filepath.Rel(parent.path, child.path); err == nil && filepath.IsLocal(rel) {
		return true
	}
	// Detect aliases on filesystems that report the same directory identity,
	// even if the two canonical names differ.
	if parent.info != nil {
		for dir := child.path; ; dir = filepath.Dir(dir) {
			if info, err := os.Stat(dir); err == nil && os.SameFile(parent.info, info) {
				return true
			}
			if filepath.Dir(dir) == dir {
				break
			}
		}
	}
	return false
}

func (s *Service) loadWorkspaceStorage(ctx context.Context, cfg *config.Config) error {
	dataDir, err := filepath.Abs(s.dataDir)
	if err != nil {
		return err
	}
	s.storageData, err = inspectDirectory(dataDir)
	if err != nil {
		return err
	}
	if s.users != nil {
		users, err := filepath.Abs(s.users.Name())
		if err != nil {
			return err
		}
		s.storageUsers, err = inspectDirectory(users)
		if err != nil {
			return err
		}
	}
	s.managedStorage = cfg.WorkspaceLocalRoots()
	s.managedS3 = cfg.WorkspaceS3Overrides()
	s.managedRoots = make(map[string]localDirectory, len(s.managedStorage))
	for _, slug := range slices.Sorted(maps.Keys(s.managedStorage)) {
		if err := checkSlug(slug); err != nil {
			return fmt.Errorf("Workspace storage config: invalid storage slug %q", slug)
		}
		path := s.managedStorage[slug].Path
		if path == "" {
			continue
		}
		dir, _ := inspectDirectory(path)
		if err := s.checkStorageOverlap(dir, "", "", nil); err != nil {
			return fmt.Errorf("Workspace storage for slug %q: %w", slug, err)
		}
		s.managedRoots[slug] = dir
	}
	rows, err := s.store.Queries().ListWorkspaceStorageOverrides(ctx)
	if err != nil {
		return err
	}
	for _, row := range rows {
		if _, managed := s.managedStorage[row.StorageSlug]; managed {
			continue
		}
		if _, managedS3 := s.managedS3[row.StorageSlug]; managedS3 {
			continue
		}
		dir, _ := inspectDirectory(row.LocalRootOverride)
		if err := s.checkStorageOverlap(dir, row.WorkspaceID, "", rows); err != nil {
			return fmt.Errorf("Workspace storage for slug %q: %w", row.StorageSlug, err)
		}
		s.workspaceRoots.Store(row.WorkspaceID, dir)
	}
	return s.checkWorkspaceS3ConflictOnInit(ctx)
}

func (s *Service) checkStorageOverlap(dir localDirectory, workspaceID, nextDefault string, rows []sqlcgen.ListWorkspaceStorageOverridesRow) error {
	if directoriesOverlap(dir, s.storageUsers) || directoriesOverlap(dir, s.storageData) {
		return ErrStorageOverlap
	}
	if nextDefault != "" {
		pending, _ := inspectDirectory(nextDefault)
		if directoriesOverlap(dir, pending) {
			return ErrStorageOverlap
		}
	}
	return s.checkOtherStorageRoots(dir, workspaceID, rows)
}

func (s *Service) checkOtherStorageRoots(dir localDirectory, workspaceID string, rows []sqlcgen.ListWorkspaceStorageOverridesRow) error {
	for _, other := range s.managedRoots {
		if directoriesOverlap(dir, other) {
			return ErrStorageOverlap
		}
	}
	for _, row := range rows {
		if row.WorkspaceID == workspaceID {
			continue
		}
		if _, managed := s.managedStorage[row.StorageSlug]; managed {
			continue
		}
		if _, managed := s.managedS3[row.StorageSlug]; managed {
			continue
		}
		other, _ := inspectDirectory(row.LocalRootOverride)
		if directoriesOverlap(dir, other) || directoriesOverlap(dir, s.workspaceOverride(row.WorkspaceID, row.StorageSlug)) {
			return ErrStorageOverlap
		}
	}
	return nil
}

// PreparedWorkspaceStorage holds a validated and pre-verified initial storage
// override ready to be persisted during Workspace provisioning or Invite creation.
type PreparedWorkspaceStorage struct {
	mode            string
	localDir        localDirectory
	s3Target        s3WorkspaceTarget
	excludeInviteID string
	verified        bool
}

// Backend returns the effective storage backend ("default", "local", or "s3").
func (p *PreparedWorkspaceStorage) Backend() string {
	if p == nil || p.mode == "" {
		return "default"
	}
	return p.mode
}

// Verified reports whether live local/S3 verification ran when preparing p.
func (p *PreparedWorkspaceStorage) Verified() bool {
	return p != nil && p.verified
}

// StorageView returns the non-secret InviteStorageView for p.
func (p *PreparedWorkspaceStorage) StorageView() config.InviteStorageView {
	if p == nil || p.mode == "" || p.mode == "default" {
		return config.InviteStorageView{Backend: "default"}
	}
	switch p.mode {
	case StorageBackendLocal:
		return config.InviteStorageView{
			Backend:   StorageBackendLocal,
			LocalRoot: p.localDir.path,
		}
	case StorageBackendS3:
		return config.InviteStorageView{
			Backend: StorageBackendS3,
			S3:      s3View(p.s3Target.cfg, p.s3Target.prefix, p.s3Target.permissions),
		}
	default:
		return config.InviteStorageView{Backend: "default"}
	}
}

func (s *Service) listActiveInviteLocalAssignments(ctx context.Context, q *sqlcgen.Queries) ([]sqlcgen.ListActiveInviteLocalStorageAssignmentsRow, error) {
	rows, err := q.ListActiveInviteLocalStorageAssignments(ctx, db.FormatTime(s.clock.Now()))
	if err != nil {
		// Allow pre-migration upgrade fixtures running an older schema to boot.
		if strings.Contains(err.Error(), "no such table: invite_storage_assignments") {
			return nil, nil
		}
		return nil, err
	}
	return rows, nil
}

func checkInviteLocalOverlap(dir localDirectory, excludeInviteID string, rows []sqlcgen.ListActiveInviteLocalStorageAssignmentsRow) error {
	for _, row := range rows {
		if excludeInviteID != "" && row.InviteID == excludeInviteID {
			continue
		}
		other, _ := inspectDirectory(row.LocalRoot)
		if directoriesOverlap(dir, other) {
			return ErrStorageOverlap
		}
	}
	return nil
}

func validateLocalDirectory(path string) (localDirectory, error) {
	if !filepath.IsAbs(path) || strings.ContainsRune(path, 0) {
		return localDirectory{}, ErrStoragePath
	}
	dir, err := inspectDirectory(path)
	if err != nil {
		return localDirectory{}, ErrStoragePath
	}
	if err := unix.Faccessat(unix.AT_FDCWD, dir.path, unix.R_OK|unix.W_OK|unix.X_OK, unix.AT_EACCESS); err != nil {
		return localDirectory{}, ErrStoragePath
	}
	root, err := dir.open()
	if err != nil {
		return localDirectory{}, ErrStoragePath
	}
	root.Close()
	// SQLite stores the canonical path. Redirecting the original
	// symlink later does not redirect a saved attachment.
	dir.configuredPath = dir.path
	return dir, nil
}

// WithStorageUpdateLock serializes Workspace storage provisioning and cache
// publication with concurrent storage updates and scans for workspaceID.
func (s *Service) WithStorageUpdateLock(workspaceID string, fn func() error) error {
	unlock := s.lockWorkspace(workspaceID)
	defer unlock()
	s.storageUpdates.Lock()
	defer s.storageUpdates.Unlock()
	return fn()
}

// WithGlobalStorageLock serializes global storage overlap checks (such as
// persisting Invite storage reservations) with Workspace storage updates.
// Callers acquiring both settingsMu and this lock must acquire settingsMu first.
func (s *Service) WithGlobalStorageLock(fn func() error) error {
	s.storageUpdates.Lock()
	defer s.storageUpdates.Unlock()
	return fn()
}

func (s *Service) WorkspaceStorage(ctx context.Context, workspaceID string) (WorkspaceStorage, error) {
	row, err := s.store.Queries().GetWorkspaceStorage(ctx, workspaceID)
	if errors.Is(err, sql.ErrNoRows) {
		return WorkspaceStorage{}, ErrNotFound
	}
	if err != nil {
		return WorkspaceStorage{}, err
	}
	var dbS3 *s3WorkspaceTarget
	if val, ok := s.workspaceS3.Load(workspaceID); ok {
		t := val.(s3WorkspaceTarget)
		dbS3 = &t
	} else if row.LocalRootOverride == "" {
		if _, managedLocal := s.managedStorage[row.StorageSlug]; !managedLocal {
			if _, managedS3 := s.managedS3[row.StorageSlug]; !managedS3 {
				if t, ok, err := s.loadWorkspaceS3OverrideFromDB(ctx, workspaceID); err != nil {
					return WorkspaceStorage{}, err
				} else if ok {
					dbS3 = &t
				}
			}
		}
	}
	return s.storageViewForWorkspace(workspaceID, row.StorageSlug, row.LocalRootOverride, dbS3), nil
}

func (s *Service) storageViewForWorkspace(workspaceID string, slug, localPath string, dbS3 *s3WorkspaceTarget) WorkspaceStorage {
	out := WorkspaceStorage{
		StorageSlug:    slug,
		Backend:        s.defaultBackend,
		DefaultBackend: s.defaultBackend,
		Source:         config.SourceDefault,
	}
	if target, remote := s.resolveS3Target(workspaceID, slug); remote {
		verified := s.cachedS3Permissions(target)
		out.VerifiedWrite = verified&s3VerifiedWrite != 0
		out.VerifiedDelete = verified&s3VerifiedDelete != 0
	}
	if s.defaultBackend == StorageBackendLocal && s.storageUsers.path != "" {
		out.DefaultPath = filepath.Join(s.storageUsers.path, slug)
	}
	if s.defaultBackend == StorageBackendS3 {
		out.DefaultS3 = s3View(s.defaultS3, config.S3WorkspacePrefix(s.defaultS3.Prefix, slug), s3Legacy)
	}
	if managed, ok := s.managedStorage[slug]; ok {
		out.LocalRoot, out.Source, out.Locked = managed.Path, managed.Source, true
		if managed.Path != "" {
			out.Backend = StorageBackendLocal
		} else {
			out.Backend = s.defaultBackend
		}
		return out
	}
	if managed, ok := s.managedS3[slug]; ok {
		out.Backend = StorageBackendS3
		out.S3 = s3View(managed.S3Settings, managed.Prefix, s3Legacy)
		out.Source, out.Locked = managed.Source, true
		return out
	}
	if dbS3 != nil {
		out.Backend = StorageBackendS3
		out.S3 = s3View(dbS3.cfg, dbS3.prefix, dbS3.permissions)
		out.Source = config.SourceDB
		return out
	}
	if localPath != "" {
		out.Backend = StorageBackendLocal
		out.LocalRoot = localPath
		out.Source = config.SourceDB
	}
	return out
}

func (s *Service) workspaceOverride(workspaceID, slug string) localDirectory {
	if _, managed := s.managedStorage[slug]; managed {
		return s.managedRoots[slug]
	}
	if dir, ok := s.workspaceRoots.Load(workspaceID); ok {
		return dir.(localDirectory)
	}
	return localDirectory{}
}

// UpdateWorkspaceStorage changes the binding with the same serialization as
// Drive writes. authorize runs inside the writer transaction before any path
// lookup. Once committed, the existing background scanner indexes the new root.
func (s *Service) UpdateWorkspaceStorage(ctx context.Context, workspaceID, path, nextDefault string, authorize func(context.Context, *sqlcgen.Queries) error) (WorkspaceStorage, error) {
	return s.updateWorkspaceStorageToLocalOrDefault(ctx, workspaceID, path, nextDefault, authorize)
}

func (s *Service) updateWorkspaceStorageToLocalOrDefault(ctx context.Context, workspaceID, path, nextDefault string, authorize func(context.Context, *sqlcgen.Queries) error) (WorkspaceStorage, error) {
	unlock := s.lockWorkspace(workspaceID)
	defer unlock()
	if err := s.RequireIdleS3StorageTx(ctx, s.store.Queries(), workspaceID); err != nil {
		return WorkspaceStorage{}, err
	}
	s.storageUpdates.Lock()
	defer s.storageUpdates.Unlock()

	var slug string
	var dir localDirectory
	var queueScan bool
	var change wsync.Change
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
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
		slug = row.StorageSlug
		if _, locked := s.managedStorage[slug]; locked {
			return config.ErrSettingLocked
		}
		if _, locked := s.managedS3[slug]; locked {
			return config.ErrSettingLocked
		}
		if path != "" {
			dir, err = validateLocalDirectory(path)
			if err != nil {
				return err
			}
			rows, err := q.ListWorkspaceStorageOverrides(ctx)
			if err != nil {
				return err
			}
			if err := s.checkStorageOverlap(dir, workspaceID, nextDefault, rows); err != nil {
				return err
			}
			inviteRows, err := s.listActiveInviteLocalAssignments(ctx, q)
			if err != nil {
				return err
			}
			if err := checkInviteLocalOverlap(dir, "", inviteRows); err != nil {
				return err
			}
		}

		queueScan = s.markIndexing(workspaceID)
		indexed, err := q.GetDriveStorageBinding(ctx, workspaceID)
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return err
		}
		if path == "" && s.defaultBackend == StorageBackendS3 {
			defaultTarget := s3WorkspaceTarget{
				cfg:    s.defaultS3,
				prefix: config.S3WorkspacePrefix(s.defaultS3.Prefix, slug),
				source: config.SourceDefault,
			}
			newBinding := defaultTarget.binding()
			if err != nil || !sameStorageDirectory(indexed, newBinding) {
				if err := s.invalidateReboundIndexTx(ctx, q, workspaceID); err != nil {
					return err
				}
				if err := rememberStorageBinding(ctx, q, workspaceID, newBinding); err != nil {
					return err
				}
			}
		} else if err != nil || !sameStorageDirectory(indexed, dir.binding()) {
			if err := s.rebindWorkspaceTx(ctx, q, workspaceID, slug, dir); err != nil {
				return err
			}
		} else if indexed.LocalRootConfiguredPath != dir.configuredPath {
			if err := rememberStorageBinding(ctx, q, workspaceID, dir.binding()); err != nil {
				return err
			}
		}
		if err := q.DeleteWorkspaceS3Override(ctx, workspaceID); err != nil {
			return err
		}
		if err := q.SetWorkspaceStorageOverride(ctx, sqlcgen.SetWorkspaceStorageOverrideParams{
			ID: workspaceID, LocalRootOverride: dir.path,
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
	s.workspaceS3.Delete(workspaceID)
	if dir.path == "" {
		s.workspaceRoots.Delete(workspaceID)
	} else {
		s.workspaceRoots.Store(workspaceID, dir)
	}
	if queueScan {
		s.startBackgroundScan([]sqlcgen.ListDriveWorkspacesRow{{WorkspaceID: workspaceID, StorageSlug: slug}}, false)
	}
	s.sync.NotifyChange(change)
	return s.storageViewForWorkspace(workspaceID, slug, dir.path, nil), nil
}

func (s *Service) appendStorageChange(ctx context.Context, q *sqlcgen.Queries, workspaceID string) (wsync.Change, error) {
	return wsync.AppendChangeTx(ctx, q, s.clock, wsync.AppendInput{
		WorkspaceID: workspaceID, Pillar: "drive", ResourceType: "storage", ResourceID: workspaceID, Op: wsync.OpUpsert,
	})
}

func (s *Service) rebindWorkspaceTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, slug string, dir localDirectory) error {
	if err := checkSlug(slug); err != nil {
		return err
	}
	if dir.path == "" {
		if s.users == nil {
			return ErrUnavailable
		}
		if err := s.users.Mkdir(slug, 0o750); err != nil && !errors.Is(err, fs.ErrExist) {
			return err
		}
	}
	root, err := s.openWorkspaceRoot(slug, dir)
	if err != nil {
		return err
	}
	defer root.Close()
	if err := s.invalidateReboundIndexTx(ctx, q, workspaceID); err != nil {
		return err
	}
	return s.seedTx(ctx, q, root, workspaceID, dir.binding())
}

// A different tree must never inherit item IDs just because it contains the
// same relative names. Invalidate the old index and its delta records together.
func (s *Service) invalidateReboundIndexTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string) error {
	if err := s.DeleteWorkspaceSearchIndexTx(ctx, q, workspaceID); err != nil {
		return err
	}
	for {
		deleted, err := q.DeleteReboundDriveItems(ctx, workspaceID)
		if err != nil {
			return err
		}
		for _, row := range deleted {
			if _, err := s.appendChange(ctx, q, workspaceID, row.ID, row.ParentID, wsync.OpDelete); err != nil {
				return err
			}
		}
		if len(deleted) == 0 {
			return nil
		}
	}
}
