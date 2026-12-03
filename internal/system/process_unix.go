//go:build linux || darwin

package system

import (
	"time"

	"golang.org/x/sys/unix"
)

func timevalToDuration(tv unix.Timeval) time.Duration {
	return time.Duration(tv.Sec)*time.Second + time.Duration(tv.Usec)*time.Microsecond
}
