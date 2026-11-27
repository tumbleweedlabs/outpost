package drive

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log/slog"
	"os"
	"path"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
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
	users   *os.Root
	rootID  string
	dataDir string
	store   *db.Store
	clock   clock.Clock
	sync    *wsync.Service
	logger  *slog.Logger

	storageData    localDirectory
	storageUsers   localDirectory
	managedStorage map[string]config.WorkspaceLocalRoot
	managedRoots   map[string]localDirectory
	workspaceRoots sync.Map // Workspace ID -> SQLite-backed root

	mutations   sync.Mutex
	unavailable sync.Map // Workspace ID -> failed scan
	indexing    sync.Map // Workspace ID -> pending scan

	scanMu         sync.Mutex
	scanCtx        context.Context
	scanCancel     context.CancelFunc
	scanWG         sync.WaitGroup
	initialStarted bool
}

func Open(ctx context.Context, cfg *config.Config, store *db.Store, clk clock.Clock, changes *wsync.Service, logger *slog.Logger) (*Service, error) {
	users, rootID, err := bindStorageRoot(ctx, cfg, store)
	if err != nil {
		return nil, err
	}
	s := &Service{users: users, rootID: rootID, dataDir: cfg.DataDir, store: store, clock: clk, sync: changes, logger: logger}
	if err := s.loadWorkspaceStorage(ctx, cfg); err != nil {
		users.Close()
		return nil, err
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
	return rememberStorageBinding(ctx, q, workspaceID, binding)
}

// StartInitialScan enumerates Workspaces from SQLite and schedules filesystem
// work after the Instance is ready to serve HTTP.
func (s *Service) StartInitialScan(ctx context.Context) error {
	var workspaces []sqlcgen.ListDriveWorkspacesRow
	if err := s.forEachWorkspace(ctx, func(workspace sqlcgen.ListDriveWorkspacesRow) error {
		workspaces = append(workspaces, workspace)
		return nil
	}); err != nil {
		return err
	}
	s.scanMu.Lock()
	if s.initialStarted {
		s.scanMu.Unlock()
		return errors.New("drive: initial scan already started")
	}
	// Start's context bounds scheduling. Workers run until Drive closes.
	if s.scanCtx == nil {
		s.scanCtx, s.scanCancel = context.WithCancel(context.WithoutCancel(ctx))
	}
	s.initialStarted = len(workspaces) != 0
	s.scanMu.Unlock()
	for _, workspace := range workspaces {
		s.indexing.Store(workspace.WorkspaceID, struct{}{})
	}
	s.startBackgroundScan(workspaces)
	return nil
}

func (s *Service) startBackgroundScan(workspaces []sqlcgen.ListDriveWorkspacesRow) {
	s.scanMu.Lock()
	defer s.scanMu.Unlock()
	if s.scanCancel == nil || len(workspaces) == 0 {
		return
	}
	s.scanWG.Add(1)
	go func() {
		defer s.scanWG.Done()
		for _, workspace := range workspaces {
			s.mutations.Lock()
			err := s.scanAndReport(s.scanCtx, workspace)
			s.indexing.Delete(workspace.WorkspaceID)
			s.mutations.Unlock()
			if err != nil {
				return
			}
		}
	}()
}

func (s *Service) ScanExisting(ctx context.Context) error {
	s.mutations.Lock()
	defer s.mutations.Unlock()
	return s.forEachWorkspace(ctx, func(workspace sqlcgen.ListDriveWorkspacesRow) error {
		return s.scanAndReport(ctx, workspace)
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

func (s *Service) scanAndReport(ctx context.Context, workspace sqlcgen.ListDriveWorkspacesRow) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	if err := s.scanWorkspace(ctx, workspace.WorkspaceID, workspace.StorageSlug); err != nil {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		s.unavailable.Store(workspace.WorkspaceID, struct{}{})
		s.logger.ErrorContext(ctx, "could not scan Workspace storage", "workspace_id", workspace.WorkspaceID, "error", err)
	} else {
		s.unavailable.Delete(workspace.WorkspaceID)
	}
	return nil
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

func (s *Service) scanWorkspace(ctx context.Context, workspaceID, slug string) error {
	dir := s.workspaceOverride(workspaceID, slug)
	binding := dir.binding()
	indexed, err := s.store.Queries().GetDriveStorageBinding(ctx, workspaceID)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return err
	}
	rebind := err != nil || !sameStorageDirectory(indexed, binding)
	if err == nil && rebind && indexed.LocalRootConfiguredPath == binding.LocalRootConfiguredPath {
		// An existing mountpoint can resolve successfully while its volume
		// is absent. An unchanged setting never authorizes a new tree.
		return fmt.Errorf("%w: restore the attached directory at its configured path", ErrUnavailable)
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
			return nil
		}
		if err != nil {
			return err
		}
	}
	root, err := s.openWorkspace(workspaceID, slug)
	if err != nil {
		return err
	}
	defer root.Close()
	return s.scan(ctx, root, workspaceID)
}

// CreateFile is the shared create-only mutation. Completed bytes become
// visible atomically. The item, watcher suppression registration, and change
// record commit together. A restart scan recovers bytes if indexing fails.
func (s *Service) CreateFile(ctx context.Context, workspaceID, parentID, rawName string, source io.Reader) (Item, error) {
	name, err := normalizeName(rawName)
	if err != nil {
		return Item{}, err
	}
	if err := s.workspaceStatus(workspaceID); err != nil {
		return Item{}, err
	}
	s.mutations.Lock()
	defer s.mutations.Unlock()
	if err := s.workspaceStatus(workspaceID); err != nil {
		return Item{}, err
	}

	slug, err := s.store.Queries().GetDriveStorageSlug(ctx, workspaceID)
	if errors.Is(err, sql.ErrNoRows) {
		return Item{}, ErrNotFound
	}
	if err != nil {
		return Item{}, err
	}
	parentPath := "."
	if parentID != "" {
		parent, err := findVisibleItem(ctx, s.store.Queries(), workspaceID, parentID)
		if err != nil {
			return Item{}, err
		}
		if parent.Kind != "folder" {
			return Item{}, ErrNotFound
		}
		parentPath = parent.RelPath
	}

	root, err := s.openWorkspace(workspaceID, slug)
	if err != nil {
		return Item{}, err
	}
	defer root.Close()
	parent, err := openRelativeDirectory(root, parentPath)
	if err != nil {
		return Item{}, err
	}
	defer parent.Close()
	if err := ctx.Err(); err != nil {
		return Item{}, err
	}
	data, err := os.OpenRoot(s.dataDir)
	if err != nil {
		return Item{}, err
	}
	defer data.Close()
	if err := data.Mkdir("uploads", 0o700); err != nil && !errors.Is(err, fs.ErrExist) {
		return Item{}, err
	}
	staging, err := openDirectory(data, "uploads")
	if err != nil {
		return Item{}, err
	}
	defer staging.Close()
	info, commitErr := commitNewFile(ctx, staging, parent, name, source)
	if info == nil {
		return Item{}, commitErr
	}
	// Once bytes are visible, finish recording them even if the caller loses
	// its connection. A startup scan recovers after a database or host failure.
	indexCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()
	found := foundItem{relPath: itemPath(parentPath, name), info: info, class: classify(name, false, visible)}
	var item sqlcgen.DriveItem
	var changes []wsync.Change
	err = s.store.WriteTx(indexCtx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		item, changes, err = s.indexItemTx(ctx, q, workspaceID, 0, found, true)
		return err
	})
	if err != nil {
		s.unavailable.Store(workspaceID, struct{}{})
		s.logger.ErrorContext(indexCtx, "could not index committed Drive file", "workspace_id", workspaceID, "error", err)
		return Item{}, errors.Join(commitErr, err)
	}
	for _, change := range changes {
		s.sync.NotifyChange(change)
	}
	return itemView(item), commitErr
}

func parentItemID(ctx context.Context, q *sqlcgen.Queries, workspaceID, rel string) (string, error) {
	parent := path.Dir(rel)
	if parent == "." {
		return "", nil
	}
	row, err := q.GetDriveItemByPath(ctx, sqlcgen.GetDriveItemByPathParams{WorkspaceID: workspaceID, RelPath: parent})
	return row.ID, err
}
