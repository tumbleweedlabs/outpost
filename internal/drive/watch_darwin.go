package drive

import (
	"os"

	"golang.org/x/sys/unix"
)

func canWatchDirectory(dir *os.Root) bool {
	f, err := dir.Open(".")
	if err != nil {
		return false
	}
	defer func() { _ = f.Close() }()
	var stat unix.Statfs_t
	return unix.Fstatfs(int(f.Fd()), &stat) == nil && stat.Flags&unix.MNT_LOCAL != 0
}
