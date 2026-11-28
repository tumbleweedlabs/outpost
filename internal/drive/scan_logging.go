package drive

import (
	"context"
	"errors"
	"io/fs"
	"log/slog"

	"github.com/fsnotify/fsnotify"
	"golang.org/x/sys/unix"
)

// scanErrorAttr keeps filesystem paths and provider text out of scan logs.
func scanErrorAttr(err error) slog.Attr {
	var status *s3StatusError
	if errors.As(err, &status) {
		return slog.Int("http_status", status.StatusCode)
	}
	var pathErr *fs.PathError
	kind := "unknown"
	switch {
	case errors.Is(err, fs.ErrPermission):
		kind = "permission_denied"
	case errors.Is(err, fs.ErrNotExist), errors.Is(err, ErrNotFound):
		kind = "not_found"
	case errors.Is(err, fs.ErrClosed):
		kind = "closed"
	case errors.Is(err, fsnotify.ErrEventOverflow):
		kind = "watch_event_overflow"
	case errors.Is(err, unix.ENOSPC):
		kind = "no_space"
	case errors.Is(err, ErrUnsafePath):
		kind = "unsafe_path"
	case errors.Is(err, ErrSourceChanged):
		kind = "source_changed"
	case errors.Is(err, ErrReadOnly):
		kind = "read_only"
	case errors.Is(err, ErrUnavailable):
		kind = "storage_unavailable"
	case errors.Is(err, context.DeadlineExceeded):
		kind = "timeout"
	case errors.Is(err, context.Canceled):
		kind = "canceled"
	case errors.As(err, &pathErr):
		kind = "filesystem"
	}
	return slog.String("error_kind", kind)
}
