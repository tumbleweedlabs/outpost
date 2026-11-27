package drive

import (
	"io/fs"
	"strconv"
	"syscall"

	"golang.org/x/sys/unix"
)

func renameNoReplace(from int, oldName string, to int, newName string) error {
	return unix.RenameatxNp(from, oldName, to, newName, unix.RENAME_EXCL)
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
