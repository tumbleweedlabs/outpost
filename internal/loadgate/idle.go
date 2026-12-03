package loadgate

import (
	"fmt"
	"strings"
	"time"
)

// Job is the part of an Admin Jobs API item the idle check reads.
type Job struct {
	ID     string    `json:"id"`
	Kind   string    `json:"kind"`
	Status string    `json:"status"`
	RunAt  time.Time `json:"run_at"`
	// ErrorSummary is set on a queued job that failed an attempt and waits
	// to be retried.
	ErrorSummary string `json:"error_summary,omitempty"`
}

// IdleState is one look at the Instance's background work.
type IdleState struct {
	// Jobs are the queued and running jobs the Jobs API returned.
	Jobs []Job
	// DriveState is the local Drive watcher's state (checking, ready or failed).
	DriveState string
}

// Busy lists what keeps the Instance from being idle, or nil when it is idle.
//
// Idle means no running job and no queued job that is due. Recurring
// maintenance (mail polling, pruning, scheduled backups) is always queued for
// a later time, so a queued job counts only once its run_at has passed,
// unless it is a retry waiting out its backoff, which is unfinished work. The
// Drive startup sweep runs outside the job queue, so its watcher must also
// report ready.
func (s IdleState) Busy(now time.Time) []string {
	var reasons []string
	for _, job := range s.Jobs {
		switch {
		case job.Status == "running":
			reasons = append(reasons, fmt.Sprintf("job %s (%s) running", job.ID, job.Kind))
		case job.Status == "queued" && !job.RunAt.After(now):
			reasons = append(reasons, fmt.Sprintf("job %s (%s) due since %s", job.ID, job.Kind, job.RunAt.Format(time.RFC3339)))
		case job.Status == "queued" && job.ErrorSummary != "":
			reasons = append(reasons, fmt.Sprintf("job %s (%s) retrying after %q", job.ID, job.Kind, job.ErrorSummary))
		}
	}
	if s.DriveState != "ready" {
		reasons = append(reasons, "drive watcher "+orUnknown(s.DriveState))
	}
	return reasons
}

func orUnknown(s string) string {
	if strings.TrimSpace(s) == "" {
		return "state unknown"
	}
	return s
}
