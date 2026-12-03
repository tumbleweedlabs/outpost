//go:build darwin

package system

import (
	"context"
	"os"
	"os/exec"
	"runtime"
	"strconv"
	"time"

	"golang.org/x/sys/unix"
)

const darwinPSRSSTimeout = 2 * time.Second

// defaultProcessReader reads cumulative CPU time via getrusage(RUSAGE_SELF)
// and current resident memory via Apple's `/bin/ps -o rss= -p <pid>` (falling
// back to ru.Maxrss in bytes if ps is unavailable). Works in static
// CGO_ENABLED=0 builds on macOS.
func defaultProcessReader() (ProcessStats, error) {
	var ru unix.Rusage
	if err := unix.Getrusage(unix.RUSAGE_SELF, &ru); err != nil {
		return ProcessStats{}, err
	}
	cpuTime := timevalToDuration(ru.Utime) + timevalToDuration(ru.Stime)

	var rssBytes int64
	if cur, ok := readDarwinCurrentRSS(os.Getpid()); ok {
		rssBytes = cur
	} else {
		rssBytes = max(int64(0), ru.Maxrss)
	}

	return ProcessStats{
		CPUTime:  cpuTime,
		RSSBytes: rssBytes,
		NumCPU:   runtime.NumCPU(),
	}, nil
}

func readDarwinCurrentRSS(pid int) (int64, bool) {
	ctx, cancel := context.WithTimeout(context.Background(), darwinPSRSSTimeout)
	defer cancel()
	out, err := exec.CommandContext(ctx, "/bin/ps", "-o", "rss=", "-p", strconv.Itoa(pid)).Output()
	if err != nil {
		return 0, false
	}
	return parsePSRSS(string(out))
}

func timevalToDuration(tv unix.Timeval) time.Duration {
	return time.Duration(tv.Sec)*time.Second + time.Duration(tv.Usec)*time.Microsecond
}
