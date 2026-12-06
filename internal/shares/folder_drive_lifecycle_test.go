package shares_test

import (
	"archive/zip"
	"bytes"
	"context"
	"errors"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/shares"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

func readZipEntries(t *testing.T, raw []byte) map[string]string {
	t.Helper()
	zr, err := zip.NewReader(bytes.NewReader(raw), int64(len(raw)))
	if err != nil {
		t.Fatalf("zip.NewReader: %v", err)
	}
	out := make(map[string]string, len(zr.File))
	for _, f := range zr.File {
		if f.FileInfo().IsDir() {
			continue
		}
		rc, err := f.Open()
		if err != nil {
			t.Fatalf("zip open %s: %v", f.Name, err)
		}
		b, err := io.ReadAll(rc)
		_ = rc.Close()
		if err != nil {
			t.Fatalf("zip read %s: %v", f.Name, err)
		}
		out[f.Name] = string(b)
	}
	return out
}

func TestPublicFolderBrowsingDownloadPreviewReferenceAndArchive(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	h := newSharesHarness(t)
	alice := h.newOwner("alice")

	// Sibling outside the shared folder must never be reachable.
	outside := h.uploadFile(alice, "", "private.txt", []byte("private outside"))

	rootFolder := h.createFolder(alice, "", "project")
	subFolder := h.createFolder(alice, rootFolder.ID, "docs")
	h.uploadFile(alice, rootFolder.ID, "readme.md", []byte("# Project\nSee [[notes]]"))
	h.uploadFile(alice, rootFolder.ID, "notes.md", []byte("nested project notes"))
	h.uploadFile(alice, subFolder.ID, "spec.txt", []byte("specification body"))

	folderLink, folderTok := h.createShare(alice, shares.CreateInput{
		ItemID: rootFolder.ID,
		Label:  "Project folder",
	})
	_, fileTok := h.createShare(alice, shares.CreateInput{
		ItemID: outside.ID,
		Label:  "Single file",
	})

	// Folder metadata resolves with kind=folder and /archive download URL.
	res, err := h.shares.ResolvePublic(ctx, folderTok, "203.0.113.50", "")
	if err != nil {
		t.Fatalf("ResolvePublic(folder): %v", err)
	}
	if res.ShareID != folderLink.ID || res.Share.Kind != "folder" || res.Share.Name != "project" ||
		res.Share.ContentType != "application/zip" || !strings.HasSuffix(res.Share.DownloadURL, "/archive") {
		t.Fatalf("unexpected folder ResolvePublic: %+v", res.Share)
	}

	// List root entries, paginate, filter, and browse nested subfolder.
	page1, err := h.shares.ListPublicFolder(ctx, folderTok, "203.0.113.50", "", "", "", "", 2)
	if err != nil || len(page1.Items) != 2 || !page1.HasMore || page1.NextCursor == nil {
		t.Fatalf("ListPublicFolder root page1 = (%+v, %v)", page1, err)
	}
	page2, err := h.shares.ListPublicFolder(ctx, folderTok, "203.0.113.50", "", "", "", *page1.NextCursor, 2)
	if err != nil || len(page2.Items) != 1 || page2.HasMore {
		t.Fatalf("ListPublicFolder root page2 = (%+v, %v)", page2, err)
	}
	var rootNames []string
	for _, entry := range append(page1.Items, page2.Items...) {
		rootNames = append(rootNames, entry.Name)
	}
	sort.Strings(rootNames)
	if strings.Join(rootNames, ",") != "docs,notes.md,readme.md" {
		t.Fatalf("root folder entries = %v, want [docs notes.md readme.md]", rootNames)
	}

	filtered, err := h.shares.ListPublicFolder(ctx, folderTok, "203.0.113.50", "", "", "readme", "", 10)
	if err != nil || len(filtered.Items) != 1 || filtered.Items[0].Name != "readme.md" {
		t.Fatalf("filtered folder listing = (%+v, %v)", filtered.Items, err)
	}

	subList, err := h.shares.ListPublicFolder(ctx, folderTok, "203.0.113.50", "", "docs", "", "", 10)
	if err != nil || len(subList.Items) != 1 || subList.Items[0].Name != "spec.txt" {
		t.Fatalf("subfolder listing = (%+v, %v)", subList.Items, err)
	}

	// Traversal outside the shared folder and calling folder APIs on a file share fail with ErrUnavailable.
	if _, err := h.shares.ListPublicFolder(ctx, folderTok, "203.0.113.50", "", "../", "", "", 10); !errors.Is(err, shares.ErrUnavailable) {
		t.Fatalf("ListPublicFolder traversal err = %v, want ErrUnavailable", err)
	}
	if _, err := h.shares.ListPublicFolder(ctx, fileTok, "203.0.113.50", "", "", "", "", 10); !errors.Is(err, shares.ErrUnavailable) {
		t.Fatalf("ListPublicFolder on file share err = %v, want ErrUnavailable", err)
	}

	// Download a nested descendant file, reject outside traversal and relative path on file share.
	dlRes, dlContent, err := h.shares.OpenPublicDownload(ctx, folderTok, "203.0.113.50", "", "docs/spec.txt", false)
	if err != nil {
		t.Fatalf("OpenPublicDownload(docs/spec.txt): %v", err)
	}
	dlBytes, err := io.ReadAll(dlContent.Reader)
	_ = dlContent.Reader.Close()
	if err != nil || string(dlBytes) != "specification body" || dlRes.Share.Name != "spec.txt" {
		t.Fatalf("descendant download = (%q, name=%q, err=%v)", string(dlBytes), dlRes.Share.Name, err)
	}
	if _, _, err := h.shares.OpenPublicDownload(ctx, folderTok, "203.0.113.50", "", "../private.txt", false); !errors.Is(err, shares.ErrUnavailable) {
		t.Fatalf("OpenPublicDownload traversal err = %v, want ErrUnavailable", err)
	}
	if _, _, err := h.shares.OpenPublicDownload(ctx, fileTok, "203.0.113.50", "", "sub.txt", false); !errors.Is(err, shares.ErrUnavailable) {
		t.Fatalf("OpenPublicDownload relative on file share err = %v, want ErrUnavailable", err)
	}

	// ResolvePublicReference resolves note links inside the shared folder and rejects file shares.
	refPath, err := h.shares.ResolvePublicReference(ctx, folderTok, "203.0.113.50", "", "readme.md", "notes", false)
	if err != nil || refPath != "notes.md" {
		t.Fatalf("ResolvePublicReference = (%q, %v), want notes.md", refPath, err)
	}
	if _, err := h.shares.ResolvePublicReference(ctx, fileTok, "203.0.113.50", "", "", "notes", false); !errors.Is(err, shares.ErrUnavailable) {
		t.Fatalf("ResolvePublicReference on file share err = %v, want ErrUnavailable", err)
	}

	// InspectPublicPreview and OpenPublicPreviewContent work for both folder descendants and single files.
	previewDetails, err := h.shares.InspectPublicPreview(ctx, folderTok, "203.0.113.50", "", "docs/spec.txt")
	if err != nil || previewDetails.Handler == "" {
		t.Fatalf("InspectPublicPreview(folder child) = (%+v, %v)", previewDetails, err)
	}
	previewStream, _, err := h.shares.OpenPublicPreviewContent(ctx, folderTok, "203.0.113.50", "", "docs/spec.txt")
	if err != nil {
		t.Fatalf("OpenPublicPreviewContent(folder child): %v", err)
	}
	previewBytes, err := io.ReadAll(previewStream.Reader)
	_ = previewStream.Reader.Close()
	if err != nil || string(previewBytes) != "specification body" {
		t.Fatalf("preview stream = (%q, %v)", string(previewBytes), err)
	}
	if _, err := h.shares.InspectPublicPreview(ctx, fileTok, "203.0.113.50", "", "nested.txt"); !errors.Is(err, shares.ErrUnavailable) {
		t.Fatalf("InspectPublicPreview relative on file share err = %v, want ErrUnavailable", err)
	}

	// Protected folder archive:
	// 1. Streams all live descendants in a ZIP.
	// 2. Keeps an already-authorized unlock valid even if UnlockLifetime passes before Write.
	// 3. Fails mid-stream if password is rotated or share is revoked.
	pw := "folder archive passphrase"
	protLink, protTok := h.createShare(alice, shares.CreateInput{
		ItemID:   rootFolder.ID,
		Label:    "Protected folder",
		Password: &pw,
	})
	grant, err := h.shares.UnlockPublic(ctx, protTok, "203.0.113.51", pw)
	if err != nil {
		t.Fatalf("UnlockPublic(folder): %v", err)
	}
	arch, err := h.shares.PreparePublicArchive(ctx, protTok, "203.0.113.51", grant, "")
	if err != nil {
		t.Fatalf("PreparePublicArchive: %v", err)
	}
	// Advance past UnlockLifetime after PreparePublicArchive: authorizedAt keeps Write valid.
	h.clock.Advance(shares.UnlockLifetime + time.Minute)
	var zipBuf bytes.Buffer
	if err := arch.Write(ctx, &zipBuf); err != nil {
		arch.Close()
		t.Fatalf("PublicArchive.Write after UnlockLifetime: %v", err)
	}
	arch.Close()
	entries := readZipEntries(t, zipBuf.Bytes())
	if entries["project/readme.md"] != "# Project\nSee [[notes]]" ||
		entries["project/notes.md"] != "nested project notes" ||
		entries["project/docs/spec.txt"] != "specification body" ||
		len(entries) != 3 {
		t.Fatalf("unexpected ZIP entries: %+v", entries)
	}

	// Re-unlock, prepare archive, then rotate password before Write -> Write must fail with ErrLocked.
	grant2, err := h.shares.UnlockPublic(ctx, protTok, "203.0.113.52", pw)
	if err != nil {
		t.Fatalf("re-unlock folder: %v", err)
	}
	arch2, err := h.shares.PreparePublicArchive(ctx, protTok, "203.0.113.52", grant2, "")
	if err != nil {
		t.Fatalf("PreparePublicArchive #2: %v", err)
	}
	if _, err := h.shares.Update(ctx, alice.principal(nil), protLink.ID, shares.UpdateInput{
		Password: strPtr("rotated archive passphrase"),
	}, "198.51.100.1"); err != nil {
		arch2.Close()
		t.Fatalf("rotate folder password: %v", err)
	}
	var rotatedBuf bytes.Buffer
	err = arch2.Write(ctx, &rotatedBuf)
	arch2.Close()
	if !errors.Is(err, shares.ErrLocked) {
		t.Fatalf("PublicArchive.Write after password rotation err = %v, want ErrLocked", err)
	}

	// PreparePublicArchive on a file share returns ErrUnavailable.
	if _, err := h.shares.PreparePublicArchive(ctx, fileTok, "203.0.113.53", "", ""); !errors.Is(err, shares.ErrUnavailable) {
		t.Fatalf("PreparePublicArchive on file share err = %v, want ErrUnavailable", err)
	}
}

func TestAutomaticRevocationAndPreservationOnDriveChanges(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	h := newSharesHarness(t)
	alice := h.newOwner("alice")

	// 1. Rename, move, and content replacement preserve the Share Link and update live metadata/bytes.
	destFolder := h.createFolder(alice, "", "archive-dir")
	doc := h.uploadFile(alice, "", "draft.txt", []byte("v1"))
	link, tok := h.createShare(alice, shares.CreateInput{ItemID: doc.ID, Label: "Living doc"})

	renamed, err := h.drive.Rename(ctx, alice.WorkspaceID, doc.ID, "final.txt")
	if err != nil || renamed.Queued() {
		t.Fatalf("drive.Rename = (%+v, %v), want immediate success", renamed, err)
	}
	view, err := h.shares.Get(ctx, alice.WorkspaceID, alice.UserID, link.ID)
	if err != nil || view.Status != shares.StatusActive || view.ItemName != "final.txt" || view.ItemPath != "final.txt" {
		t.Fatalf("Get after rename = (%+v, %v)", view, err)
	}

	if moved, err := h.drive.Transfer(ctx, alice.WorkspaceID, destFolder.ID, []string{renamed.Immediate.Item.ID}, false); err != nil || moved.Queued() {
		t.Fatalf("drive.Transfer (move) = (%+v, %v), want immediate success", moved, err)
	}
	view, err = h.shares.Get(ctx, alice.WorkspaceID, alice.UserID, link.ID)
	if err != nil || view.Status != shares.StatusActive || view.ItemPath != "archive-dir/final.txt" {
		t.Fatalf("Get after move = (%+v, %v)", view, err)
	}

	// Replace content via Drive's upload conflict -> If-Match replace flow.
	_, err = h.drive.CommitFile(ctx, alice.WorkspaceID, destFolder.ID, "final.txt", bytes.NewReader([]byte("v2 updated body")), drive.FileCommitOptions{})
	var conflict *drive.UploadConflict
	if !errors.As(err, &conflict) || conflict.ETag == "" {
		t.Fatalf("expected *drive.UploadConflict with ETag on colliding upload, got err=%v", err)
	}
	if _, err := h.drive.CommitFile(ctx, alice.WorkspaceID, destFolder.ID, "final.txt", bytes.NewReader([]byte("v2 updated body")), drive.FileCommitOptions{
		IfMatch: conflict.ETag,
	}); err != nil {
		t.Fatalf("drive.CommitFile replace: %v", err)
	}
	res, content, err := h.shares.OpenPublicDownload(ctx, tok, "203.0.113.60", "", "", false)
	if err != nil {
		t.Fatalf("OpenPublicDownload after replace: %v", err)
	}
	got, err := io.ReadAll(content.Reader)
	_ = content.Reader.Close()
	if err != nil || string(got) != "v2 updated body" || res.Share.SizeBytes != int64(len("v2 updated body")) {
		t.Fatalf("downloaded replaced file = (%q, size=%d, err=%v)", string(got), res.Share.SizeBytes, err)
	}

	// 2. TrashImpact accurately counts only active links in the subtree (ignoring revoked/expired).
	parent := h.createFolder(alice, "", "team")
	child := h.uploadFile(alice, parent.ID, "plan.txt", []byte("plan"))
	parentLink, parentTok := h.createShare(alice, shares.CreateInput{ItemID: parent.ID, Label: "Parent active"})
	childActive, childTok := h.createShare(alice, shares.CreateInput{ItemID: child.ID, Label: "Child active"})
	childRevoked, _ := h.createShare(alice, shares.CreateInput{ItemID: child.ID, Label: "Child revoked"})
	if err := h.shares.Revoke(ctx, alice.principal(nil), childRevoked.ID, "198.51.100.1"); err != nil {
		t.Fatalf("revoke childRevoked: %v", err)
	}
	shortExp := h.clock.Now().Add(time.Minute)
	childExpired, _ := h.createShare(alice, shares.CreateInput{ItemID: child.ID, Label: "Child expired", ExpiresAt: &shortExp})
	h.clock.Advance(2 * time.Minute)

	impact, err := h.shares.TrashImpact(ctx, alice.WorkspaceID, []string{parent.ID})
	if err != nil {
		t.Fatalf("TrashImpact: %v", err)
	}
	if impact.ActiveShareCount != 2 || impact.AffectedItemCount != 2 {
		t.Fatalf("TrashImpact = %+v, want ActiveShareCount=2 AffectedItemCount=2", impact)
	}
	if _, err := h.shares.TrashImpact(ctx, alice.WorkspaceID, nil); !errors.Is(err, drive.ErrInvalidSelection) {
		t.Fatalf("TrashImpact(empty) err = %v, want drive.ErrInvalidSelection", err)
	}
	if _, err := h.shares.TrashImpact(ctx, alice.WorkspaceID, []string{parent.ID, parent.ID}); !errors.Is(err, drive.ErrInvalidSelection) {
		t.Fatalf("TrashImpact(duplicate) err = %v, want drive.ErrInvalidSelection", err)
	}

	// 3. Trashing the parent folder atomically revokes both the folder share and descendant file share,
	//    and restoring from Trash does NOT reactivate revoked links.
	h.resetChanges()
	if trashed, err := h.drive.Trash(ctx, alice.WorkspaceID, []string{parent.ID}); err != nil || trashed.Queued() {
		t.Fatalf("drive.Trash(parent) = (%+v, %v), want immediate success", trashed, err)
	}
	for _, tc := range []struct {
		id, tok string
	}{
		{parentLink.ID, parentTok},
		{childActive.ID, childTok},
	} {
		v, err := h.shares.Get(ctx, alice.WorkspaceID, alice.UserID, tc.id)
		if err != nil {
			t.Fatalf("Get(%s) after trash: %v", tc.id, err)
		}
		if v.Status != shares.StatusRevoked || v.RevokedReason != "trashed" {
			t.Fatalf("share %s after trash = (status=%q, reason=%q), want (revoked, trashed)", tc.id, v.Status, v.RevokedReason)
		}
		if _, err := h.shares.ResolvePublic(ctx, tc.tok, "203.0.113.61", ""); !errors.Is(err, shares.ErrUnavailable) {
			t.Fatalf("ResolvePublic(%s) after trash err = %v, want ErrUnavailable", tc.id, err)
		}
		actions := h.auditActions(tc.id)
		if len(actions) == 0 || actions[len(actions)-1] != "share.revoked" {
			t.Fatalf("share %s audit actions = %v, want trailing share.revoked", tc.id, actions)
		}
	}
	// Verify sync changes included share OpDelete events for every unrevoked link
	// on the trashed items (both active links plus the expired-but-unrevoked link).
	var deletedShareIDs []string
	for _, ch := range h.recordedChanges() {
		if ch.Pillar == "shares" && ch.Op == wsync.OpDelete {
			deletedShareIDs = append(deletedShareIDs, ch.ResourceID)
		}
	}
	sort.Strings(deletedShareIDs)
	wantDeleted := []string{parentLink.ID, childActive.ID, childExpired.ID}
	sort.Strings(wantDeleted)
	if strings.Join(deletedShareIDs, ",") != strings.Join(wantDeleted, ",") {
		t.Fatalf("share delete sync changes = %v, want %v", deletedShareIDs, wantDeleted)
	}

	if restored, err := h.drive.Restore(ctx, alice.WorkspaceID, parent.ID); err != nil || restored.Queued() {
		t.Fatalf("drive.Restore(parent) = (%+v, %v), want immediate success", restored, err)
	}
	afterRestore, err := h.shares.Get(ctx, alice.WorkspaceID, alice.UserID, childActive.ID)
	if err != nil || afterRestore.Status != shares.StatusRevoked {
		t.Fatalf("share should remain revoked after restore, got (%+v, %v)", afterRestore, err)
	}

	// 4. External filesystem deletion: ScanExisting marks target_missing during grace,
	//    then once the missing grace period has elapsed ScanExisting permanently revokes
	//    the link with target_deleted.
	h.drive.SetLocalMissingGrace(time.Hour)
	ephemeral := h.uploadFile(alice, "", "vanish.txt", []byte("gone soon"))
	vanishLink, vanishTok := h.createShare(alice, shares.CreateInput{ItemID: ephemeral.ID, Label: "Vanish"})

	if err := os.Remove(filepath.Join(h.workspaceRoot(alice), "vanish.txt")); err != nil {
		t.Fatalf("os.Remove vanish.txt: %v", err)
	}
	if err := h.drive.ScanExisting(ctx); err != nil {
		t.Fatalf("ScanExisting (missing grace): %v", err)
	}
	missingView, err := h.shares.Get(ctx, alice.WorkspaceID, alice.UserID, vanishLink.ID)
	if err != nil || missingView.Status != shares.StatusTargetMissing {
		t.Fatalf("Get during missing grace = (%+v, %v), want StatusTargetMissing", missingView, err)
	}
	if _, err := h.shares.ResolvePublic(ctx, vanishTok, "203.0.113.62", ""); !errors.Is(err, shares.ErrUnavailable) {
		t.Fatalf("ResolvePublic during missing grace err = %v, want ErrUnavailable", err)
	}

	// Drive's local scan compares missing_since against wall-clock time; backdate
	// missing_since past the grace window relative to both clocks so the next
	// ScanExisting expires the item deterministically without sleeping.
	earliestNow := time.Now().UTC()
	if fakeNow := h.clock.Now().UTC(); fakeNow.Before(earliestNow) {
		earliestNow = fakeNow
	}
	expiredMissingSince := earliestNow.Add(-2 * time.Hour).UnixNano()
	if _, err := h.store.Writer().ExecContext(ctx, `UPDATE drive_items SET missing_since = ? WHERE id = ?`, expiredMissingSince, ephemeral.ID); err != nil {
		t.Fatalf("backdate missing_since: %v", err)
	}
	if err := h.drive.ScanExisting(ctx); err != nil {
		t.Fatalf("ScanExisting (post grace): %v", err)
	}
	deletedView, err := h.shares.Get(ctx, alice.WorkspaceID, alice.UserID, vanishLink.ID)
	if err != nil || deletedView.Status != shares.StatusRevoked || deletedView.RevokedReason != "target_deleted" {
		t.Fatalf("Get after missing grace = (%+v, %v), want (revoked, target_deleted)", deletedView, err)
	}

	// 5. Direct RevokeForItemsTx revokes active links for multiple items in one write tx.
	f1 := h.uploadFile(alice, "", "batch1.txt", []byte("1"))
	f2 := h.uploadFile(alice, "", "batch2.txt", []byte("2"))
	l1, _ := h.createShare(alice, shares.CreateInput{ItemID: f1.ID})
	l2, _ := h.createShare(alice, shares.CreateInput{ItemID: f2.ID})
	var batchChanges []wsync.Change
	err = h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		batchChanges, err = h.shares.RevokeForItemsTx(ctx, q, alice.WorkspaceID, []string{f1.ID, f2.ID}, "custom_cleanup")
		return err
	})
	if err != nil {
		t.Fatalf("RevokeForItemsTx: %v", err)
	}
	if len(batchChanges) != 2 {
		t.Fatalf("RevokeForItemsTx changes = %d, want 2", len(batchChanges))
	}
	for _, id := range []string{l1.ID, l2.ID} {
		v, err := h.shares.Get(ctx, alice.WorkspaceID, alice.UserID, id)
		if err != nil || v.Status != shares.StatusRevoked || v.RevokedReason != "custom_cleanup" {
			t.Fatalf("Get(%s) after RevokeForItemsTx = (%+v, %v)", id, v, err)
		}
	}
}
