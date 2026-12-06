package drive_test

import (
	"net/http"
	"path/filepath"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/testutil/apiclient"
)

func TestNoteFolderCountsCountDirectNotesOnly(t *testing.T) {
	t.Parallel()
	f := newDriveFixture(t)
	root := f.TI.WorkspaceStoragePath(t, f.Alice.WorkspaceID)
	bobRoot := f.TI.WorkspaceStoragePath(t, f.Bob.WorkspaceID)
	notesFolder := defaultNoteFolder(t, f.TI, f.AliceCookie)

	apiclient.WriteFixtureFile(t, filepath.Join(root, "Notes", "Top.md"), []byte("# Top\n"))
	apiclient.WriteFixtureFile(t, filepath.Join(root, "Notes", "Projects", "One.md"), []byte("one"))
	apiclient.WriteFixtureFile(t, filepath.Join(root, "Notes", "Projects", "Two.md"), []byte("two"))
	apiclient.WriteFixtureFile(t, filepath.Join(root, "Notes", "Projects", "Plain.txt"), []byte("not a note"))
	apiclient.WriteFixtureFile(t, filepath.Join(root, "Notes", "Projects", ".hidden.md"), []byte("hidden"))
	apiclient.WriteFixtureFile(t, filepath.Join(root, "Notes", "Projects", "Deep", "Three.md"), []byte("three"))
	apiclient.WriteFixtureFile(t, filepath.Join(root, "Files", "Outside.md"), []byte("outside Notes"))
	apiclient.WriteFixtureFile(t, filepath.Join(bobRoot, "Notes", "Projects", "Bob.md"), []byte("bob"))
	if err := f.TI.Instance.Drive().ScanExisting(t.Context()); err != nil {
		t.Fatal(err)
	}

	resp, body := driveGetAfterIndex(t, f.TI, f.AliceCookie, notesBasePath+"/folders")
	apiclient.AssertStatus(t, resp, body, http.StatusOK, "")
	list := apiclient.Decode[drive.NoteFolderList](t, body)

	projects := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "?parent_id="+notesFolder.ID).Items, "Projects")
	deep := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "?parent_id="+projects.ID).Items, "Deep")
	files := driveItemNamed(t, listDrive(t, f.TI, f.AliceCookie, "").Items, "Files")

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
