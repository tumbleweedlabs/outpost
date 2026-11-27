package drive

import (
	"io/fs"
	"syscall"
	"testing"
)

type mountInfo struct {
	fs.FileInfo
	stat *syscall.Stat_t
}

func (i mountInfo) Sys() any { return i.stat }

func TestStorageBindingIgnoresMountDeviceNumber(t *testing.T) {
	t.Parallel()
	dir := localDirectory{configuredPath: "/mnt/workspace", path: "/mnt/workspace"}
	dir.info = mountInfo{stat: &syscall.Stat_t{Dev: 10, Ino: 42}}
	before := dir.binding()
	dir.info = mountInfo{stat: &syscall.Stat_t{Dev: 11, Ino: 42}}
	if after := dir.binding(); before != after {
		t.Fatalf("mount device change changed the binding: %+v != %+v", before, after)
	}
}
