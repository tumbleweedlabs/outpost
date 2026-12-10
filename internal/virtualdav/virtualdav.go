// Package virtualdav provides cycle-free change tracking, revision bumping,
// tombstone management, token_epoch rotation, and deterministic sync tokens
// for built-in read-only virtual DAV collections (such as Birthdays and Tasks).
package virtualdav

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"errors"
	"fmt"
	"strconv"
	"strings"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
)

const (
	// KindBirthdays identifies the built-in read-only Birthdays CalDAV collection.
	KindBirthdays = "birthdays"
	// KindTasks identifies the built-in read-only Tasks CalDAV collection.
	KindTasks = "tasks"

	// SlugBirthdays is the CalDAV URL segment for the virtual Birthdays calendar.
	SlugBirthdays = "_birthdays"
	// SlugTasks is the CalDAV URL segment for the virtual Tasks calendar.
	SlugTasks = "_tasks"

	// DefaultEpoch is the initial token_epoch reported for a virtual collection
	// before its first row is written.
	DefaultEpoch int64 = 1
)

// State describes the current sync cursor state of a Workspace's virtual DAV
// collection.
type State struct {
	Revision   int64
	TokenEpoch int64
	LastDate   string
	UpdatedAt  string
}

func stateFromRow(row sqlcgen.VirtualDavCollection) State {
	return State{
		Revision:   row.Revision,
		TokenEpoch: row.TokenEpoch,
		LastDate:   row.LastDate,
		UpdatedAt:  row.UpdatedAt,
	}
}

func isMissingTableError(err error) bool {
	if err == nil {
		return false
	}
	msg := err.Error()
	return strings.Contains(msg, "no such table: virtual_dav_collections") ||
		strings.Contains(msg, "no such table: virtual_dav_changes")
}

// ReadStateTx returns the current state of (workspaceID, kind) without writing
// to the database. Callers may invoke this inside a strict ReadTx.
func ReadStateTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, kind string) (State, error) {
	row, err := q.GetVirtualDAVCollection(ctx, sqlcgen.GetVirtualDAVCollectionParams{
		WorkspaceID: workspaceID,
		Kind:        kind,
	})
	if errors.Is(err, sql.ErrNoRows) || isMissingTableError(err) {
		return State{Revision: 0, TokenEpoch: DefaultEpoch}, nil
	}
	if err != nil {
		return State{}, err
	}
	return stateFromRow(row), nil
}

// EnsureCollectionTx guarantees a virtual_dav_collections row exists for
// (workspaceID, kind) without advancing its revision or epoch if present.
func EnsureCollectionTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, kind, updatedAt string) (State, error) {
	row, err := q.EnsureVirtualDAVCollection(ctx, sqlcgen.EnsureVirtualDAVCollectionParams{
		WorkspaceID: workspaceID,
		Kind:        kind,
		UpdatedAt:   updatedAt,
	})
	if err != nil {
		return State{}, err
	}
	return stateFromRow(row), nil
}

// BumpRevisionTx increments the collection revision without modifying any
// member change row.
func BumpRevisionTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, kind, updatedAt string) (State, error) {
	row, err := q.BumpVirtualDAVCollectionRevision(ctx, sqlcgen.BumpVirtualDAVCollectionRevisionParams{
		WorkspaceID: workspaceID,
		Kind:        kind,
		UpdatedAt:   updatedAt,
	})
	if err != nil {
		return State{}, err
	}
	return stateFromRow(row), nil
}

// RotateEpochTx increments token_epoch and revision and clears obsolete
// tombstones so any client holding a prior sync token receives 403
// valid-sync-token and performs a clean initial resync.
func RotateEpochTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, kind, updatedAt string) (State, error) {
	row, err := q.RotateVirtualDAVTokenEpoch(ctx, sqlcgen.RotateVirtualDAVTokenEpochParams{
		WorkspaceID: workspaceID,
		Kind:        kind,
		UpdatedAt:   updatedAt,
	})
	if isMissingTableError(err) {
		return State{Revision: 0, TokenEpoch: DefaultEpoch}, nil
	}
	if err != nil {
		return State{}, err
	}
	if err := q.DeleteVirtualDAVTombstones(ctx, sqlcgen.DeleteVirtualDAVTombstonesParams{
		WorkspaceID: workspaceID,
		Kind:        kind,
	}); err != nil {
		return State{}, err
	}
	return stateFromRow(row), nil
}

// SyncMemberTx reconciles one virtual collection member against virtual_dav_changes
// inside the caller's write transaction.
//
// When present is true and an active row with the exact same etag already
// exists, SyncMemberTx is a no-op and returns (false, nil) without bumping the
// collection revision. When present is false and the member is absent or
// already tombstoned, it is likewise a no-op. Otherwise it bumps the collection
// revision and records the live entry or tombstone, returning (true, nil).
func SyncMemberTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, kind, name, etag string, present bool, updatedAt string) (bool, error) {
	existing, err := q.GetVirtualDAVChange(ctx, sqlcgen.GetVirtualDAVChangeParams{
		WorkspaceID: workspaceID,
		Kind:        kind,
		Name:        name,
	})
	if isMissingTableError(err) {
		return false, nil
	}
	found := true
	if errors.Is(err, sql.ErrNoRows) {
		found = false
	} else if err != nil {
		return false, err
	}

	if present {
		if found && !existing.Deleted && existing.Etag == etag {
			return false, nil
		}
		col, err := q.BumpVirtualDAVCollectionRevision(ctx, sqlcgen.BumpVirtualDAVCollectionRevisionParams{
			WorkspaceID: workspaceID,
			Kind:        kind,
			UpdatedAt:   updatedAt,
		})
		if err != nil {
			return false, err
		}
		if err := q.UpsertVirtualDAVChange(ctx, sqlcgen.UpsertVirtualDAVChangeParams{
			WorkspaceID: workspaceID,
			Kind:        kind,
			Name:        name,
			Revision:    col.Revision,
			Etag:        etag,
			Deleted:     false,
		}); err != nil {
			return false, err
		}
		return true, nil
	}

	if !found || existing.Deleted {
		return false, nil
	}
	col, err := q.BumpVirtualDAVCollectionRevision(ctx, sqlcgen.BumpVirtualDAVCollectionRevisionParams{
		WorkspaceID: workspaceID,
		Kind:        kind,
		UpdatedAt:   updatedAt,
	})
	if err != nil {
		return false, err
	}
	if err := q.UpsertVirtualDAVChange(ctx, sqlcgen.UpsertVirtualDAVChangeParams{
		WorkspaceID: workspaceID,
		Kind:        kind,
		Name:        name,
		Revision:    col.Revision,
		Etag:        "",
		Deleted:     true,
	}); err != nil {
		return false, err
	}
	return true, nil
}

// UpsertMemberTx records a live member when its content ETag is new or changed.
func UpsertMemberTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, kind, name, etag, updatedAt string) (bool, error) {
	return SyncMemberTx(ctx, q, workspaceID, kind, name, etag, true, updatedAt)
}

// MarkDeletedTx records a tombstone if the member is currently active.
func MarkDeletedTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, kind, name, updatedAt string) (bool, error) {
	return SyncMemberTx(ctx, q, workspaceID, kind, name, "", false, updatedAt)
}

// ContentETag computes a deterministic strong quoted ETag from a serialized
// representation so unrelated edits to the backing record never churn the ETag.
func ContentETag(raw string) string {
	sum := sha256.Sum256([]byte(raw))
	return `"` + hex.EncodeToString(sum[:16]) + `"`
}

// SyncToken formats the RFC 6578 sync token (and CS:getctag) for a virtual
// collection: `<scheme>virtual-<kind>-<workspaceID>:<epoch>:<revision>`.
func SyncToken(scheme, kind, workspaceID string, epoch, revision int64) string {
	return scheme + "virtual-" + kind + "-" + workspaceID + ":" +
		strconv.FormatInt(epoch, 10) + ":" + strconv.FormatInt(revision, 10)
}

// ParseSyncToken validates a client-supplied virtual collection sync token
// against the current epoch and revision. An empty token represents an initial
// sync and returns (0, true). Any token from another scheme, kind, workspace,
// or epoch, or with a negative/future revision, returns (0, false).
func ParseSyncToken(value, scheme, kind, workspaceID string, currentEpoch, currentRevision int64) (int64, bool) {
	if value == "" {
		return 0, true
	}
	prefix := scheme + "virtual-" + kind + "-" + workspaceID + ":" + strconv.FormatInt(currentEpoch, 10) + ":"
	revStr, ok := strings.CutPrefix(value, prefix)
	if !ok {
		return 0, false
	}
	rev, err := strconv.ParseInt(revStr, 10, 64)
	if err != nil || rev < 0 || rev > currentRevision || value != prefix+strconv.FormatInt(rev, 10) {
		return 0, false
	}
	return rev, true
}

// CollectionETag formats a strong quoted ETag for the virtual collection itself.
func CollectionETag(kind, workspaceID string, epoch, revision int64) string {
	return fmt.Sprintf(`"virtual-%s-%s-%d-%d"`, kind, workspaceID, epoch, revision)
}

// MemberName returns the canonical CalDAV member filename for a resource ID.
func MemberName(resourceID string) string {
	return resourceID + ".ics"
}
