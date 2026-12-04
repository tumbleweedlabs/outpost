package app_test

import (
	"net/http"
	"path/filepath"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/drive"
)

func TestNoteFolderCountsCountDirectNotesOnly(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	root := f.ti.WorkspaceStoragePath(t, f.alice.WorkspaceID)
	bobRoot := f.ti.WorkspaceStoragePath(t, f.bob.WorkspaceID)
	notesFolder := defaultNoteFolder(t, f.ti, f.aliceCookie)

	driveFixtureFile(t, filepath.Join(root, "Notes", "Top.md"), []byte("# Top\n"))
	driveFixtureFile(t, filepath.Join(root, "Notes", "Projects", "One.md"), []byte("one"))
	driveFixtureFile(t, filepath.Join(root, "Notes", "Projects", "Two.md"), []byte("two"))
	driveFixtureFile(t, filepath.Join(root, "Notes", "Projects", "Plain.txt"), []byte("not a note"))
	driveFixtureFile(t, filepath.Join(root, "Notes", "Projects", ".hidden.md"), []byte("hidden"))
	driveFixtureFile(t, filepath.Join(root, "Notes", "Projects", "Deep", "Three.md"), []byte("three"))
	driveFixtureFile(t, filepath.Join(root, "Files", "Outside.md"), []byte("outside Notes"))
	driveFixtureFile(t, filepath.Join(bobRoot, "Notes", "Projects", "Bob.md"), []byte("bob"))
	if err := f.ti.Instance.Drive().ScanExisting(t.Context()); err != nil {
		t.Fatal(err)
	}

	resp, body := driveGetAfterIndex(t, f.ti, f.aliceCookie, notesBasePath+"/folders")
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	list := decodeIsolation[drive.NoteFolderList](t, body)

	projects := driveItemNamed(t, listDrive(t, f.ti, f.aliceCookie, "?parent_id="+notesFolder.ID).Items, "Projects")
	deep := driveItemNamed(t, listDrive(t, f.ti, f.aliceCookie, "?parent_id="+projects.ID).Items, "Deep")
	files := driveItemNamed(t, listDrive(t, f.ti, f.aliceCookie, "").Items, "Files")

	got := map[string]int64{}
	for _, count := range list.NoteCounts {
		got[count.FolderID] = count.Count
	}
	want := map[string]int64{notesFolder.ID: 1, projects.ID: 2, deep.ID: 1}
	if len(got) != len(want) {
		t.Fatalf("note counts = %+v, want %+v", got, want)
	}
	for id, count := range want {
		if got[id] != count {
			t.Fatalf("note count for %s = %d, want %d (all: %+v)", id, got[id], count, got)
		}
	}
	if _, ok := got[files.ID]; ok {
		t.Fatalf("Markdown outside Notes was counted: %+v", got)
	}
}
