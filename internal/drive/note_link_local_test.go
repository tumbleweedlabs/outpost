package drive

import (
	"errors"
	"io/fs"
	"os"
	"strings"
	"testing"
)

func TestLinkRewritePreservesLocalReplacementAfterVersionCheck(t *testing.T) {
	t.Parallel()
	root, err := os.OpenRoot(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	const name = "Source.md"
	rewrite := localLinkRewrite{before: "[[Old]]", after: "[[New]]"}
	if err := root.WriteFile(name, []byte(rewrite.before), 0o640); err != nil {
		t.Fatal(err)
	}
	observed, err := root.Lstat(name)
	if err != nil {
		t.Fatal(err)
	}
	external := "external edit"
	info, err := commitLocalLinkRewrite(t.Context(), root, name, observed, rewrite, func() error {
		if err := stageBytes(root, "edit.tmp", strings.NewReader(external)); err != nil {
			return err
		}
		return root.Rename("edit.tmp", name)
	})
	if info != nil || !errors.Is(err, ErrSourceChanged) {
		t.Fatalf("publication after an external replacement = %v, %v", info, err)
	}
	if data, err := root.ReadFile(name); err != nil || string(data) != external {
		t.Fatalf("external replacement survived = %q, %v", data, err)
	}
	entries, err := fs.ReadDir(root.FS(), ".")
	if err != nil || len(entries) != 1 {
		t.Fatalf("unexpected staging files after conflict: %v, %v", entries, err)
	}
}
