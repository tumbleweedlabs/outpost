package drive

import "golang.org/x/sys/unix"

func renameNoReplace(from int, oldName string, to int, newName string) error {
	return unix.Renameat2(from, oldName, to, newName, unix.RENAME_NOREPLACE)
}
