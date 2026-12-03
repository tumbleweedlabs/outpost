//go:build linux

package system

import (
	"os"
	"runtime"
	"time"

	"golang.org/x/sys/unix"
)

// defaultProcessReader reads cumulative CPU time via getrusage(RUSAGE_SELF) and
// current resident memory from /proc/self/statm (falling back to ru.Maxrss in
// KiB if /proc is unavailable). Works in static CGO_ENABLED=0 builds.
func defaultProcessReader() (ProcessStats, error) {
	var ru unix.Rusage
	if err := unix.Getrusage(unix.RUSAGE_SELF, &ru); err != nil {
		return ProcessStats{}, err
	}
	cpuTime := timevalToDuration(ru.Utime) + timevalToDuration(ru.Stime)

	var rssBytes int64
	if raw, err := os.ReadFile("/proc/self/statm"); err == nil {
		if parsed, ok := parseProcStatmRSS(string(raw), int64(os.Getpagesize())); ok {
			rssBytes = parsed
		}
	}
	if rssBytes <= 0 && ru.Maxrss > 0 {
		// On Linux, getrusage.Maxrss is reported in kibibytes.
		rssBytes = mulClampInt64(uint64(ru.Maxrss), 1024)
	}

	return ProcessStats{
		CPUTime:  cpuTime,
		RSSBytes: rssBytes,
		NumCPU:   runtime.NumCPU(),
	}, nil
}

func timevalToDuration(tv unix.Timeval) time.Duration {
	return time.Duration(tv.Sec)*time.Second + time.Duration(tv.Usec)*time.Microsecond
}
