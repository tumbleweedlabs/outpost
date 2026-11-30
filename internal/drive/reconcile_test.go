package drive

import (
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
)

func TestDriveReconcilesLocalIncarnations(t *testing.T) {
	now := time.Unix(100, 0)
	const (
		inode    = "2:17"
		original = inode + "@50:1"
		reused   = inode + "@90:2"
	)
	for _, tc := range []struct {
		name, oldIdentity, newIdentity, oldHash, newHash string
		samePath, alreadyMissing, keepsID                bool
	}{
		{name: "reused inode", oldIdentity: original, newIdentity: reused, oldHash: "before", newHash: "after"},
		{name: "reused inode with identical bytes", oldIdentity: original, newIdentity: reused, oldHash: "before", newHash: "before"},
		{name: "active path keeps identity through replacement", oldIdentity: original, newIdentity: reused, samePath: true, oldHash: "before", newHash: "after", keepsID: true},
		{name: "missing path cannot return with a reused inode", oldIdentity: original, newIdentity: reused, samePath: true, alreadyMissing: true, oldHash: "before", newHash: "before"},
		{name: "rename and edit", oldIdentity: original, newIdentity: original, oldHash: "before", newHash: "after", keepsID: true},
		{name: "return to original path during grace", oldIdentity: original, newIdentity: original, samePath: true, alreadyMissing: true, keepsID: true},
		{name: "legacy row observed at original path", oldIdentity: inode, newIdentity: original, samePath: true, keepsID: true},
		{name: "legacy move before first scan", oldIdentity: inode, newIdentity: original, oldHash: "before", newHash: "before", keepsID: true},
		{name: "legacy return with changed bytes", oldIdentity: inode, newIdentity: original, samePath: true, alreadyMissing: true, oldHash: "before", newHash: "after"},
		{name: "no birth time with changed bytes", oldIdentity: inode, newIdentity: inode, oldHash: "before", newHash: "after"},
		{name: "no birth time with unchanged bytes", oldIdentity: inode, newIdentity: inode, oldHash: "before", newHash: "before", keepsID: true},
		{name: "different inode with unchanged bytes", oldIdentity: original, newIdentity: "2:19@90:2", oldHash: "before", newHash: "before", keepsID: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			row := sqlcgen.DriveItem{
				ID: "old-id", RelPath: "old.txt", Kind: "file", SizeBytes: 20,
				LocalIdentity: tc.oldIdentity, ContentHash: tc.oldHash,
			}
			if tc.alreadyMissing {
				row.MissingSince = now.Add(-time.Second).UnixNano()
			}
			found := foundItem{relPath: "new.txt", sizeBytes: 20, localID: tc.newIdentity, contentHash: tc.newHash}
			if tc.samePath {
				found.relPath = row.RelPath
			}
			prior := map[string]sqlcgen.DriveItem{row.RelPath: row}
			missing := map[string]sqlcgen.DriveItem{}
			if !tc.samePath || tc.alreadyMissing {
				missing[row.RelPath] = row
			}
			matches := matchDriveItems([]foundItem{found}, prior, missing, now, LocalMissingGrace)
			if got := matches[found.relPath].ID; (got == row.ID) != tc.keepsID {
				t.Fatalf("matched ID = %q, want prior ID retained = %t", got, tc.keepsID)
			}
		})
	}
}

func TestDriveReconcilesFolderFromMatchedChildUnlessInodeWasReused(t *testing.T) {
	now := time.Unix(100, 0)
	prior := map[string]sqlcgen.DriveItem{
		"reports": {ID: "old-folder", RelPath: "reports", Kind: "folder", LocalIdentity: "2:17@50:1"},
		"reports/report.txt": {
			ID: "old-report", RelPath: "reports/report.txt", Kind: "file", LocalIdentity: "2:19@50:1",
		},
	}
	for _, tc := range []struct{ name, folderIdentity, wantFolderID string }{
		{name: "unknown incarnation", folderIdentity: "2:17", wantFolderID: "old-folder"},
		{name: "reused inode", folderIdentity: "2:17@90:2"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			seen := []foundItem{
				{relPath: "moved", isDir: true, localID: tc.folderIdentity},
				{relPath: "moved/report.txt", localID: "2:19@50:1"},
			}
			matches := matchDriveItems(seen, prior, prior, now, LocalMissingGrace)
			if got := matches["moved/report.txt"].ID; got != "old-report" {
				t.Fatalf("recognized child matched ID %q, want old-report", got)
			}
			if got := matches["moved"].ID; got != tc.wantFolderID {
				t.Fatalf("folder matched ID %q, want %q", got, tc.wantFolderID)
			}
		})
	}
}

func TestLocalMissingGraceDefaultsToThreeSecondsUnlessSet(t *testing.T) {
	var service Service
	if got := service.missingGrace(); got != 3*time.Second {
		t.Fatalf("unset grace = %v, want the 3s default", got)
	}
	service.SetLocalMissingGrace(time.Hour)
	if got := service.missingGrace(); got != time.Hour {
		t.Fatalf("grace after setting an hour = %v", got)
	}
	for _, restore := range []time.Duration{0, -time.Second} {
		service.SetLocalMissingGrace(time.Hour)
		service.SetLocalMissingGrace(restore)
		if got := service.missingGrace(); got != LocalMissingGrace {
			t.Fatalf("grace after setting %v = %v, want the default", restore, got)
		}
	}
}
