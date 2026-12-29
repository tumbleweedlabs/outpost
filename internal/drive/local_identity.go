package drive

import (
	"io/fs"
	"os"
	"strings"
)

func localInode(info fs.FileInfo) string {
	// localIdentity includes ctime for write/version checks. It changes on
	// rename and must be excluded from move identity.
	stat := localIdentity(info)
	if end := strings.LastIndexByte(stat, ':'); end >= 0 {
		return stat[:end]
	}
	return ""
}

func localIdentityAt(dir *os.File, name string, info fs.FileInfo) string {
	inode := localInode(info)
	if inode == "" {
		return ""
	}
	incarnation := localIncarnationAt(dir, name, info)
	if incarnation == "" {
		return inode
	}
	return inode + "@" + incarnation
}

func localIdentityIn(parent *os.Root, name string, info fs.FileInfo) string {
	dir, err := parent.Open(".")
	if err == nil {
		defer func() { _ = dir.Close() }()
	}
	return localIdentityAt(dir, name, info)
}

func inodePart(identity string) string {
	inode, _, _ := strings.Cut(identity, "@")
	return inode
}

func matchesLocalInode(previous, current string) bool {
	return previous != "" && inodePart(previous) == inodePart(current) && !reusedLocalInode(previous, current)
}

// A bare device/inode (including legacy rows) cannot prove a move. Identical
// content is still useful unless the two observations prove inode reuse.
func reusedLocalInode(previous, current string) bool {
	if previous == current {
		return false
	}
	oldInode, _, oldKnown := strings.Cut(previous, "@")
	newInode, _, newKnown := strings.Cut(current, "@")
	return oldKnown && newKnown && oldInode == newInode
}
