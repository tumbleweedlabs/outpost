package drive

import (
	"context"
	"errors"
	"io"
	"io/fs"
	"os"
	"strings"

	"github.com/google/uuid"
	"golang.org/x/sys/unix"
)

type localLinkRewrite struct {
	before string
	after  string
}

func commitLocalLinkRewrite(ctx context.Context, parent *os.Root, name string, observed fs.FileInfo, rewrite localLinkRewrite, validate func() error) (fs.FileInfo, error) {
	stage := temporaryName()
	if err := stageBytes(parent, stage, strings.NewReader(rewrite.after)); err != nil {
		return nil, err
	}
	// Until the exchange, this name contains only our staged bytes.
	disposable := true
	defer func() {
		if disposable {
			_ = parent.Remove(stage)
		}
	}()
	if err := setStagedFileMode(parent, stage, observed.Mode().Perm()); err != nil {
		return nil, err
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if err := validate(); err != nil {
		return nil, err
	}
	committed, keepStage, err := exchangeLinkSource(parent, name, stage, observed, rewrite)
	disposable = !keepStage
	return committed, err
}

// An exchange keeps the actual displaced entry available for verification.
// A stat followed by an overwriting rename could discard an external atomic
// save in the interval between those syscalls.
func exchangeLinkSource(parent *os.Root, name, stage string, observed fs.FileInfo, rewrite localLinkRewrite) (fs.FileInfo, bool, error) {
	dir, err := parent.Open(".")
	if err != nil {
		return nil, false, err
	}
	defer func() { _ = dir.Close() }()
	staged, err := parent.Lstat(stage)
	if err != nil {
		return nil, false, err
	}
	swap := func() error { return renameExchange(int(dir.Fd()), name, stage) }
	if err := swap(); err != nil {
		return nil, false, err
	}
	if _, ok := matchesExchangedNote(parent, stage, observed, rewrite.before); ok {
		if committed, ok := matchesExchangedNote(parent, name, staged, rewrite.after); ok {
			return committed, false, dir.Sync()
		}
		// A later editor already changed the newly published file.
		return nil, false, ErrSourceChanged
	}
	// Restore the displaced version only while our own rewrite is still
	// visible. A second replacement racing the restoration is also retained.
	if _, ok := matchesExchangedNote(parent, name, staged, rewrite.after); ok {
		if err := swap(); err == nil {
			if _, ok := matchesExchangedNote(parent, stage, staged, rewrite.after); ok {
				return nil, false, errors.Join(ErrSourceChanged, dir.Sync())
			}
		}
	}
	recovery := suffixedName(name, " (link update recovery "+uuid.NewString()+")", true)
	if err := renameExclusive(parent, stage, parent, recovery); err != nil {
		// Keep the displaced entry at the temporary path if publication of
		// the recovery name fails.
		return nil, true, errors.Join(ErrPartialMutation, err)
	}
	return nil, false, errors.Join(ErrPartialMutation, dir.Sync())
}

func matchesExchangedNote(parent *os.Root, name string, expected fs.FileInfo, content string) (fs.FileInfo, bool) {
	file, err := parent.OpenFile(name, os.O_RDONLY|unix.O_NOFOLLOW|unix.O_NONBLOCK, 0)
	if err != nil {
		return nil, false
	}
	defer func() { _ = file.Close() }()
	info, err := file.Stat()
	// The exchange itself can change ctime. Verify identity and exact bytes
	// in addition to the metadata that a rename leaves alone.
	if err != nil || !info.Mode().IsRegular() || !os.SameFile(info, expected) ||
		info.Mode() != expected.Mode() || !info.ModTime().Equal(expected.ModTime()) || info.Size() != int64(len(content)) {
		return nil, false
	}
	data, err := io.ReadAll(io.LimitReader(file, int64(len(content))+1))
	if err != nil || string(data) != content {
		return nil, false
	}
	after, err := parent.Lstat(name)
	return after, err == nil && selfWriteFingerprint(after) == selfWriteFingerprint(info)
}
