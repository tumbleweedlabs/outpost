package drive

import (
	"io/fs"
	"os"
	"strconv"
	"syscall"

	"golang.org/x/sys/unix"
)

func renameNoReplace(from int, oldName string, to int, newName string) error {
	return unix.Renameat2(from, oldName, to, newName, unix.RENAME_NOREPLACE)
}

func renameExchange(dir int, a, b string) error {
	return unix.Renameat2(dir, a, dir, b, unix.RENAME_EXCHANGE)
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
		strconv.FormatInt(stat.Ctim.Nano(), 10)
}

func localIncarnationAt(dir *os.File, name string, info fs.FileInfo) string {
	stat, ok := info.Sys().(*syscall.Stat_t)
	if !ok || dir == nil {
		return ""
	}
	const mask = unix.STATX_INO | unix.STATX_TYPE | unix.STATX_CTIME | unix.STATX_BTIME
	var observed unix.Statx_t
	err := unix.Statx(int(dir.Fd()), name, unix.AT_SYMLINK_NOFOLLOW|unix.AT_NO_AUTOMOUNT, mask, &observed)
	// Bind birth time to the preceding lstat/fstat. A racing replacement may
	// have changed the directory entry, even if it got the same inode number.
	if err != nil || observed.Mask&mask != mask || observed.Ino != uint64(stat.Ino) ||
		unix.Mkdev(observed.Dev_major, observed.Dev_minor) != uint64(stat.Dev) ||
		observed.Mode&unix.S_IFMT != uint16(stat.Mode)&unix.S_IFMT ||
		observed.Ctime.Sec != int64(stat.Ctim.Sec) || observed.Ctime.Nsec != uint32(stat.Ctim.Nsec) ||
		observed.Btime.Sec == 0 && observed.Btime.Nsec == 0 {
		return ""
	}
	return strconv.FormatInt(observed.Btime.Sec, 10) + ":" + strconv.FormatUint(uint64(observed.Btime.Nsec), 10)
}
