package loadgate

import (
	"encoding/json"
	"fmt"
	"strings"
	"sync"
)

// JobRetries watches the Admin event stream for jobs that failed an attempt
// and were queued again. The job manager does not log a retried error, and a
// later success clears it, so the stream is the only place a SQLite busy
// error inside a job shows. The Instance redacts every job error to an
// allowlisted summary that names SQLite and lock errors "database error" or
// "database busy".
type JobRetries struct {
	mu    sync.Mutex
	busy  int
	all   int
	lines []string
}

// Observe reads one Admin event.
func (j *JobRetries) Observe(ev Event) {
	if ev.Name != "job.updated" {
		return
	}
	var update struct {
		Job struct {
			ID           string `json:"id"`
			Kind         string `json:"kind"`
			Status       string `json:"status"`
			Attempts     int    `json:"attempts"`
			ErrorSummary string `json:"error_summary"`
		} `json:"job"`
	}
	if json.Unmarshal([]byte(ev.Data), &update) != nil {
		return
	}
	job := update.Job
	if job.Status != "queued" || job.ErrorSummary == "" {
		return
	}
	j.mu.Lock()
	defer j.mu.Unlock()
	j.all++
	if strings.Contains(job.ErrorSummary, "database") {
		j.busy++
	}
	if len(j.lines) < maxKeptErrorLines {
		j.lines = append(j.lines, fmt.Sprintf("job %s (%s) attempt %d retried after %q", job.ID, job.Kind, job.Attempts, job.ErrorSummary))
	}
}

// Counts returns the database-error retries and all retries seen.
func (j *JobRetries) Counts() (busy, all int) {
	j.mu.Lock()
	defer j.mu.Unlock()
	return j.busy, j.all
}

// Lines returns the first retries seen, for the report.
func (j *JobRetries) Lines() []string {
	j.mu.Lock()
	defer j.mu.Unlock()
	return append([]string(nil), j.lines...)
}
