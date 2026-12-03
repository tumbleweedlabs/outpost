package db

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"syscall"
)

// ErrDataDirLocked reports that another Outpost process (such as `outpost serve`)
// currently holds the data-directory lock.
var ErrDataDirLocked = errors.New("Outpost data directory is in use; stop outpost serve or wait for the other Outpost command to finish")

// LockDataDir prevents multiple Outpost processes from serving or performing
// offline mutations against the same data directory. Closing the file releases
// the OS lock, including after a process crash. The lock file stays in place.
func LockDataDir(dir string) (*os.File, error) {
	if err := os.MkdirAll(dir, 0o750); err != nil {
		return nil, fmt.Errorf("create Outpost data directory: %w", err)
	}
	file, err := os.OpenFile(filepath.Join(dir, "outpost.lock"), os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil, fmt.Errorf("open Outpost data lock: %w", err)
	}
	if err := syscall.Flock(int(file.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		_ = file.Close()
		if errors.Is(err, syscall.EWOULDBLOCK) {
			return nil, ErrDataDirLocked
		}
		return nil, fmt.Errorf("lock Outpost data directory: %w", err)
	}
	return file, nil
}
