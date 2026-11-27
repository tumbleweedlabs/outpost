package drive

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"log/slog"
	"os"
	"path"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/fsnotify/fsnotify"

	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

var (
	ErrNotFound    = errors.New("drive: item not found")
	ErrUnavailable = errors.New("drive: Workspace storage unavailable")
	ErrIndexing    = errors.New("drive: Workspace indexing")
)

var starterFolders = [...]string{"Files", "Photos", "Music", "Videos", "Notes"}

// Service owns the pinned users directory, root provisioning, and all writes
// to the Drive index. Scans and file commits serialize filesystem changes
// against each other. SQLite transactions are kept out of file streaming.
type Service struct {
	users          *os.Root
	rootID         string
	dataDir        string
	trashRetention time.Duration
	store          *db.Store
	clock          clock.Clock
	sync           *wsync.Service
	jobs           *jobs.Manager
	searchEnabled  bool
	logger         *slog.Logger

	storageData    localDirectory
	storageUsers   localDirectory
	managedStorage map[string]config.WorkspaceLocalRoot
	managedRoots   map[string]localDirectory
	workspaceRoots sync.Map // Workspace ID -> SQLite-backed root

	storageUpdates  sync.Mutex // Serialize attachment overlap checks and binding publication.
	mutationLocksMu sync.Mutex
	mutationLocks   map[string]*workspaceMutationLock
	uploadLocksMu   sync.Mutex
	uploadLocks     map[string]*workspaceMutationLock
	unavailable     sync.Map // Workspace ID -> failed scan
	indexing        sync.Map // Workspace ID -> pending scan

	scanMu             sync.Mutex
	scanCtx            context.Context
	scanCancel         context.CancelFunc
	scanWG             sync.WaitGroup
	monitors           map[string]*workspaceMonitor
	newWatcher         func() (*fsnotify.Watcher, error)
	onWatchStatus      func(string, WatchStatus)
	onItemsInvalidated func(ctx context.Context, q *sqlcgen.Queries, workspaceID string, itemIDs []string, reason string) ([]wsync.Change, error)
}

// SetOnItemsInvalidated registers a transactional hook invoked whenever Drive
// items are moved to Trash or permanently expired from the index.
func (s *Service) SetOnItemsInvalidated(fn func(ctx context.Context, q *sqlcgen.Queries, workspaceID string, itemIDs []string, reason string) ([]wsync.Change, error)) {
	s.onItemsInvalidated = fn
}

func Open(ctx context.Context, cfg *config.Config, store *db.Store, clk clock.Clock, changes *wsync.Service, logger *slog.Logger) (*Service, error) {
	users, rootID, err := bindStorageRoot(ctx, cfg, store)
	if err != nil {
		return nil, err
	}
	s := &Service{users: users, rootID: rootID, dataDir: cfg.DataDir, store: store, clock: clk, sync: changes, logger: logger,
		trashRetention: time.Duration(cfg.DriveTrashRetentionDays) * 24 * time.Hour,
		mutationLocks:  make(map[string]*workspaceMutationLock), uploadLocks: make(map[string]*workspaceMutationLock),
		monitors:   make(map[string]*workspaceMonitor),
		newWatcher: func() (*fsnotify.Watcher, error) { return fsnotify.NewBufferedWatcher(256) }}
	s.searchEnabled = detectDriveSearchTables(ctx, store)
	if err := s.loadWorkspaceStorage(ctx, cfg); err != nil {
		users.Close()
		return nil, err
	}
	if err := s.reapPrivateUploads(ctx); err != nil {
		users.Close()
		return nil, fmt.Errorf("clean up upload staging: %w", err)
	}
	return s, nil
}

func (s *Service) Close() error {
	s.scanMu.Lock()
	if s.scanCancel != nil {
		s.scanCancel()
		s.scanCancel = nil
	}
	s.scanMu.Unlock()
	s.scanWG.Wait()
	return s.users.Close()
}

// AllocateSlug runs inside the account writer transaction. It never adopts
// bytes from a directory that belongs to a deleted account or has no DB owner.
func (s *Service) AllocateSlug(ctx context.Context, q *sqlcgen.Queries, username string) (string, error) {
	base := strings.NewReplacer(".", "-", "_", "-").Replace(username)
	for n := 1; ; n++ {
		if err := ctx.Err(); err != nil {
			return "", err
		}
		slug := base
		if n > 1 {
			slug += "-" + strconv.Itoa(n)
		}
		if _, err := normalizeName(slug); err != nil {
			continue
		}
		used, err := q.StorageSlugExists(ctx, slug)
		if err != nil {
			return "", err
		}
		if used {
			continue
		}
		// Config keys can outlive an account. A new account must not inherit
		// a previously configured directory by requesting that username.
		if _, reserved := s.managedStorage[slug]; reserved {
			continue
		}
		existing, err := findEquivalentName(s.users, slug)
		if err != nil {
			return "", err
		}
		if existing == "" {
			return slug, nil
		}
	}
}

func (s *Service) openWorkspace(workspaceID, slug string) (*os.Root, error) {
	return s.openWorkspaceRoot(slug, s.workspaceOverride(workspaceID, slug))
}

func (s *Service) openWorkspaceRoot(slug string, dir localDirectory) (*os.Root, error) {
	if err := checkSlug(slug); err != nil {
		return nil, err
	}
	if dir.path != "" {
		return dir.open()
	}
	return openDirectory(s.users, slug)
}

// openWorkspaceStorage resolves the live binding for an already provisioned
// Workspace. Scans and mutations use this entry point.
func (s *Service) openWorkspaceStorage(ctx context.Context, q *sqlcgen.Queries, workspaceID string) (*os.Root, error) {
	slug, err := q.GetDriveStorageSlug(ctx, workspaceID)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, ErrNotFound
	}
	if err != nil {
		return nil, err
	}
	return s.openWorkspace(workspaceID, slug)
}

// ProvisionNewTx seeds storage within the account transaction. If a later DB
// step rolls back, a retry allocates a fresh slug rather than claiming an
// unowned directory. Startup adopts directories only for known Workspaces.
func (s *Service) ProvisionNewTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, slug string) error {
	if err := checkSlug(slug); err != nil {
		return err
	}
	if err := s.users.Mkdir(slug, 0o750); err != nil {
		return err
	}
	root, err := s.openWorkspace(workspaceID, slug)
	if err != nil {
		return err
	}
	defer root.Close()
	return s.seedTx(ctx, q, root, workspaceID, s.workspaceOverride(workspaceID, slug).binding())
}

func (s *Service) seedTx(ctx context.Context, q *sqlcgen.Queries, root *os.Root, workspaceID string, binding sqlcgen.GetDriveStorageBindingRow) error {
	for _, seed := range starterFolders {
		name, info, created, err := ensureFolder(root, seed)
		if err != nil {
			return err
		}
		row, _, err := s.indexItemTx(ctx, q, workspaceID, 0, foundItem{relPath: name, info: info, class: visible}, created)
		if err != nil {
			return err
		}
		if seed == "Notes" {
			if err := q.RegisterNoteFolder(ctx, sqlcgen.RegisterNoteFolderParams{
				WorkspaceID: workspaceID, ItemID: row.ID,
			}); err != nil {
				return err
			}
		}
	}
	if err := s.markSearchSchemaCurrentTx(ctx, q, workspaceID); err != nil {
		return err
	}
	return rememberStorageBinding(ctx, q, workspaceID, binding)
}

// StartInitialScan schedules the startup sweep before serving HTTP and starts
// following Workspaces created after the Instance came online.
func (s *Service) StartInitialScan(ctx context.Context) error {
	var workspaces []sqlcgen.ListDriveWorkspacesRow
	if err := s.forEachWorkspace(ctx, func(workspace sqlcgen.ListDriveWorkspacesRow) error {
		workspaces = append(workspaces, workspace)
		return nil
	}); err != nil {
		return err
	}
	s.scanMu.Lock()
	if s.scanCtx == nil {
		s.scanCtx, s.scanCancel = context.WithCancel(context.WithoutCancel(ctx))
		s.scanWG.Go(s.discoverWorkspaces)
	}
	s.scanMu.Unlock()
	s.startBackgroundScan(workspaces, true)
	return nil
}

func (s *Service) ScanExisting(ctx context.Context) error {
	return s.forEachWorkspace(ctx, func(workspace sqlcgen.ListDriveWorkspacesRow) error {
		unlock := s.lockWorkspace(workspace.WorkspaceID)
		defer unlock()
		_, err := s.scanAndReport(ctx, workspace, false, nil)
		if ctx.Err() != nil {
			return err
		}
		return nil // Keep inspecting other Workspaces after a storage failure.
	})
}

func (s *Service) forEachWorkspace(ctx context.Context, visit func(sqlcgen.ListDriveWorkspacesRow) error) error {
	var after string
	for {
		workspaces, err := s.store.Queries().ListDriveWorkspaces(ctx, after)
		if err != nil || len(workspaces) == 0 {
			return err
		}
		for _, workspace := range workspaces {
			if err := visit(workspace); err != nil {
				return err
			}
			after = workspace.WorkspaceID
		}
	}
}

func (s *Service) scanAndReport(ctx context.Context, workspace sqlcgen.ListDriveWorkspacesRow, startup bool, observeDir func(*os.Root, string)) (scanOutcome, error) {
	outcome, err := s.scanWorkspace(ctx, workspace.WorkspaceID, workspace.StorageSlug, startup, observeDir)
	if ctx.Err() != nil {
		return outcome, ctx.Err()
	}
	if err != nil {
		if _, failed := s.unavailable.LoadOrStore(workspace.WorkspaceID, struct{}{}); !failed {
			s.logger.ErrorContext(ctx, "could not scan Workspace storage", "workspace_id", workspace.WorkspaceID, "error", err)
		}
	} else {
		s.unavailable.Delete(workspace.WorkspaceID)
	}
	return outcome, err
}

func (s *Service) workspaceStatus(workspaceID string) error {
	if _, pending := s.indexing.Load(workspaceID); pending {
		return ErrIndexing
	}
	if _, failed := s.unavailable.Load(workspaceID); failed {
		return ErrUnavailable
	}
	return nil
}

func (s *Service) scanWorkspace(ctx context.Context, workspaceID, slug string, startup bool, observeDir func(*os.Root, string)) (scanOutcome, error) {
	dir := s.workspaceOverride(workspaceID, slug)
	binding := dir.binding()
	indexed, err := s.store.Queries().GetDriveStorageBinding(ctx, workspaceID)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return scanOutcome{}, err
	}
	rebind := err != nil || !sameStorageDirectory(indexed, binding)
	if err == nil && rebind && indexed.LocalRootConfiguredPath == binding.LocalRootConfiguredPath {
		// An existing mountpoint can resolve successfully while its volume
		// is absent. An unchanged setting never authorizes a new tree.
		return scanOutcome{}, fmt.Errorf("%w: restore the attached directory at its configured path", ErrUnavailable)
	}
	if rebind || indexed != binding {
		err = s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			// The account can be removed while this background scan is
			// queued. Check its live mapping before creating directories.
			if _, err := q.GetDriveStorageSlug(ctx, workspaceID); err != nil {
				return err
			}
			if rebind {
				return s.rebindWorkspaceTx(ctx, q, workspaceID, slug, dir)
			}
			return rememberStorageBinding(ctx, q, workspaceID, binding)
		})
		if errors.Is(err, sql.ErrNoRows) {
			return scanOutcome{}, nil
		}
		if err != nil {
			return scanOutcome{}, err
		}
	}
	root, err := s.openWorkspaceStorage(ctx, s.store.Queries(), workspaceID)
	if errors.Is(err, ErrNotFound) {
		return scanOutcome{}, nil
	}
	if err != nil {
		return scanOutcome{}, err
	}
	defer root.Close()
	return s.scan(ctx, root, workspaceID, startup, observeDir)
}

func parentItemID(ctx context.Context, q *sqlcgen.Queries, workspaceID, rel string) (string, error) {
	parent := path.Dir(rel)
	if parent == "." {
		return "", nil
	}
	row, err := q.GetDriveItemByPath(ctx, sqlcgen.GetDriveItemByPathParams{WorkspaceID: workspaceID, RelPath: parent})
	return row.ID, err
}
