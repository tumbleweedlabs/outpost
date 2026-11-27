package drive

import "golang.org/x/sys/unix"

func renameNoReplace(from int, oldName string, to int, newName string) error {
	return unix.RenameatxNp(from, oldName, to, newName, unix.RENAME_EXCL)
}
