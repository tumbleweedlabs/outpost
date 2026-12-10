package drive

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"strings"

	"github.com/google/uuid"

	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
)

const (
	rootIDSetting  = "drive.local_root_id"
	stageIDSetting = "drive.stage_id"
	rootMarker     = ".outpost-storage-id"
	pendingRoot    = "pending:"
)

// uploadStagingID preserves the staging namespace when the Instance default
// changes. S3-first Instances need a namespace for writable local overrides.
func uploadStagingID(ctx context.Context, store *db.Store, rootID string) (string, error) {
	q := store.Queries()
	saved, err := q.GetSetting(ctx, stageIDSetting)
	if err == nil {
		return saved.Value, nil
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return "", err
	}
	if rootID != "" {
		return rootID, nil
	}
	saved, err = q.GetSetting(ctx, rootIDSetting)
	if err == nil {
		rootID, _ := strings.CutPrefix(saved.Value, pendingRoot)
		return rootID, nil
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return "", err
	}
	stageID := uuid.NewString()
	return stageID, store.SetOperationalSetting(ctx, stageIDSetting, stageID)
}

func bindStorageRoot(ctx context.Context, cfg *config.Config, store *db.Store) (*os.Root, string, error) {
	saved, err := store.Queries().GetSetting(ctx, rootIDSetting)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return nil, "", err
	}
	rootID, pending := strings.CutPrefix(saved.Value, pendingRoot)
	rootPath := cfg.LocalStorageRoot()
	if cfg.StorageLocalRoot == "" && rootID == "" {
		// A default root on the Instance data volume can be initialized on
		// first use. Configured directories must already be mounted.
		if err := os.MkdirAll(rootPath, 0o750); err != nil {
			return nil, "", err
		}
	}
	base, err := os.OpenRoot(rootPath)
	if err != nil {
		return nil, "", fmt.Errorf("open storage root; check that the configured directory is mounted: %w", err)
	}
	defer base.Close()

	marker, err := readRootMarker(base)
	if err != nil {
		return nil, "", err
	}
	switch {
	case marker != "":
		if marker != rootID {
			return nil, "", errors.New("storage root belongs to another Instance; restore the expected mounted directory")
		}
		if pending {
			if err := store.SetOperationalSetting(ctx, rootIDSetting, rootID); err != nil {
				return nil, "", err
			}
		}
	case rootID != "" && !pending:
		return nil, "", errors.New("storage root identity is missing; restore the mounted directory and its .outpost-storage-id file")
	default:
		if err := prepareLegacyRoot(ctx, store.Queries(), base, cfg.StorageLocalRoot != "", pending); err != nil {
			return nil, "", err
		}
		if rootID == "" {
			rootID = uuid.NewString()
			// Reserve the identity before touching the filesystem. A crash
			// after publishing the marker can finalize the same reservation.
			if err := store.SetOperationalSetting(ctx, rootIDSetting, pendingRoot+rootID); err != nil {
				return nil, "", err
			}
		}
		if _, err := commitNewFile(ctx, base, base, rootMarker, strings.NewReader(rootID)); err != nil {
			return nil, "", fmt.Errorf("write storage root identity: %w", err)
		}
		if err := store.SetOperationalSetting(ctx, rootIDSetting, rootID); err != nil {
			return nil, "", err
		}
	}

	users, err := openDirectory(base, "users")
	if err != nil {
		return nil, "", fmt.Errorf("open the marked storage root's users directory: %w", err)
	}
	return users, rootID, nil
}

func prepareLegacyRoot(ctx context.Context, q *sqlcgen.Queries, base *os.Root, configured, pending bool) error {
	first, err := q.ListDriveWorkspaces(ctx, "")
	if err != nil {
		return err
	}
	users, err := openDirectory(base, "users")
	if errors.Is(err, fs.ErrNotExist) && (!configured || len(first) == 0) && !pending {
		// Check for provisioned Workspaces before adding even the users
		// directory. An absent legacy mount must stay unmodified.
		if err := validateLegacyWorkspaces(ctx, q, nil); err != nil {
			return err
		}
		if err := base.Mkdir("users", 0o750); err != nil && !errors.Is(err, fs.ErrExist) {
			return err
		}
		users, err = openDirectory(base, "users")
	}
	if err != nil {
		return fmt.Errorf("unmarked storage root must contain the existing users directory: %w", err)
	}
	defer users.Close()
	return validateLegacyWorkspaces(ctx, q, users)
}

func validateLegacyWorkspaces(ctx context.Context, q *sqlcgen.Queries, users *os.Root) error {
	var after string
	for {
		batch, err := q.ListDriveWorkspaces(ctx, after)
		if err != nil || len(batch) == 0 {
			return err
		}
		for _, workspace := range batch {
			after = workspace.WorkspaceID
			binding, err := q.GetDriveStorageBinding(ctx, workspace.WorkspaceID)
			if errors.Is(err, sql.ErrNoRows) {
				continue
			}
			if err != nil {
				return err
			}
			if binding.LocalRootPath != "" {
				// Workspaces with a local directory override or S3 storage do not live under users/<slug>.
				continue
			}
			if users == nil {
				return errors.New("existing Workspaces require the original storage tree")
			}
			if err := checkSlug(workspace.StorageSlug); err != nil {
				return err
			}
			root, err := openDirectory(users, workspace.StorageSlug)
			if err != nil {
				return fmt.Errorf("storage root does not contain provisioned Workspace %s: %w", workspace.WorkspaceID, err)
			}
			_ = root.Close()
		}
	}
}

func readRootMarker(base *os.Root) (string, error) {
	info, err := base.Lstat(rootMarker)
	if errors.Is(err, fs.ErrNotExist) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	if !info.Mode().IsRegular() || info.Size() != 36 {
		return "", errors.New("invalid .outpost-storage-id file")
	}
	raw, err := base.ReadFile(rootMarker)
	if err != nil {
		return "", err
	}
	marker := string(raw)
	id, err := uuid.Parse(marker)
	if err != nil || id.String() != marker {
		return "", errors.New("invalid .outpost-storage-id file")
	}
	return marker, nil
}

// ValidateRoot checks a proposed destination without modifying it.
func (s *Service) ValidateRoot(ctx context.Context, q *sqlcgen.Queries, path string) error {
	base, err := os.OpenRoot(path)
	if err != nil {
		return errors.New("open the destination storage directory before changing this setting")
	}
	defer base.Close()
	marker, err := readRootMarker(base)
	if err != nil || marker != s.rootID {
		return errors.New("the destination must contain this Instance's users directory and .outpost-storage-id file")
	}
	users, err := openDirectory(base, "users")
	if err != nil {
		return errors.New("the destination must contain the existing users directory")
	}
	defer users.Close()
	dir, err := inspectDirectory(filepath.Join(path, "users"))
	if err != nil {
		return err
	}
	rows, err := q.ListWorkspaceStorageOverrides(ctx)
	if err != nil {
		return err
	}
	if err := s.checkOtherStorageRoots(dir, "", rows); err != nil {
		return err
	}
	inviteRows, err := s.listActiveInviteLocalAssignments(ctx, q)
	if err != nil {
		return err
	}
	if err := checkInviteLocalOverlap(dir, "", inviteRows); err != nil {
		return err
	}
	return validateLegacyWorkspaces(ctx, q, users)
}
