//go:build !linux && !darwin

package system

import (
	"math"
	"runtime"
)

func defaultProcessReader() (ProcessStats, error) {
	var mem runtime.MemStats
	runtime.ReadMemStats(&mem)
	return ProcessStats{
		RSSBytes: int64(min(mem.Sys, uint64(math.MaxInt64))),
		NumCPU:   runtime.NumCPU(),
	}, nil
}
