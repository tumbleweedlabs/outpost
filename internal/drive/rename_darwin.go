package drive

import (
	"io/fs"
	"os"
	"strconv"
	"syscall"

	"golang.org/x/sys/unix"
)

func renameNoReplace(from int, oldName string, to int, newName string) error {
	return unix.RenameatxNp(from, oldName, to, newName, unix.RENAME_EXCL)
}

func renameExchange(dir int, a, b string) error {
	return unix.RenameatxNp(dir, a, dir, b, unix.RENAME_SWAP)
}

// localIdentity includes ctime so rewriting bytes and restoring the mtime
// does not look like the original Outpost commit.
func localIdentity(info fs.FileInfo) string {
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok {
		return ""
	}
	return strconv.FormatUint(uint64(stat.Dev), 10) + ":" +
		strconv.FormatUint(stat.Ino, 10) + ":" +
		strconv.FormatInt(stat.Ctimespec.Nano(), 10)
}

func localIncarnationAt(_ *os.File, _ string, info fs.FileInfo) string {
	stat, ok := info.Sys().(*syscall.Stat_t)
	// macOS supports setting birth time. The kernel provides inode
	// generation only on some filesystems and to privileged callers.
	if !ok || stat.Gen == 0 {
		return ""
	}
	return "g:" + strconv.FormatUint(uint64(stat.Gen), 10)
}
