package system

import (
	"strconv"
	"strings"
	"time"
)

// ProcessStats holds point-in-time OS process measurements sampled by the
// monitoring sampler.
type ProcessStats struct {
	// CPUTime is the cumulative user + system CPU time consumed by this process.
	CPUTime time.Duration
	// RSSBytes is the process resident memory size in bytes.
	RSSBytes int64
	// NumCPU is the logical CPU count used to normalize CPU percentage. When
	// <= 0, the sampler falls back to runtime.NumCPU().
	NumCPU int
}

// ProcessReader reads OS-level process CPU time and resident memory.
// Tests can replace the default reader via SamplerOptions.ProcessReader or
// Sampler.SetProcessReader.
type ProcessReader func() (ProcessStats, error)

// parseProcStatmRSS extracts resident memory bytes from a Linux /proc/self/statm
// line ("size resident shared text lib data dt"). It is kept in a
// platform-independent file so package unit tests exercise it on macOS as well.
func parseProcStatmRSS(raw string, pageSize int64) (int64, bool) {
	if pageSize <= 0 {
		return 0, false
	}
	fields := strings.Fields(raw)
	if len(fields) < 2 {
		return 0, false
	}
	pages, err := strconv.ParseInt(fields[1], 10, 64)
	if err != nil || pages < 0 {
		return 0, false
	}
	return mulClampInt64(uint64(pages), uint64(pageSize)), true
}

// parsePSRSS extracts resident memory bytes from `ps -o rss= -p <pid>` output
// (which reports current resident set size in kibibytes).
func parsePSRSS(raw string) (int64, bool) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return 0, false
	}
	kib, err := strconv.ParseInt(trimmed, 10, 64)
	if err != nil || kib < 0 {
		return 0, false
	}
	return mulClampInt64(uint64(kib), 1024), true
}
