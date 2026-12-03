package loadgate

import (
	"bytes"
	"encoding/json"
	"io"
	"regexp"
	"strings"
	"sync"
)

var busyPattern = regexp.MustCompile(`(?i)sqlite_busy|database is locked|database table is locked`)

// maxKeptBusyLines caps how many offending lines a report repeats.
const maxKeptBusyLines = 20

// LogWatcher reads an Instance's JSON log stream line by line. It counts lines
// that report SQLite lock contention, copies every line to a sink, and tells
// waiters when the server logs that it is listening.
type LogWatcher struct {
	sink io.Writer

	mu        sync.Mutex
	partial   []byte
	busy      int
	busyLines []string
	listening chan string
}

// NewLogWatcher returns a watcher that copies each line to sink (may be nil).
func NewLogWatcher(sink io.Writer) *LogWatcher {
	return &LogWatcher{sink: sink, listening: make(chan string, 1)}
}

// Write implements io.Writer for the child process's stdout and stderr.
func (w *LogWatcher) Write(p []byte) (int, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.sink != nil {
		_, _ = w.sink.Write(p)
	}
	w.partial = append(w.partial, p...)
	for {
		i := bytes.IndexByte(w.partial, '\n')
		if i < 0 {
			break
		}
		line := string(w.partial[:i])
		w.partial = w.partial[i+1:]
		w.observeLocked(line)
	}
	return len(p), nil
}

func (w *LogWatcher) observeLocked(line string) {
	if busyPattern.MatchString(line) {
		w.busy++
		if len(w.busyLines) < maxKeptBusyLines {
			w.busyLines = append(w.busyLines, strings.TrimSpace(line))
		}
	}
	if addr, ok := listeningAddr(line); ok {
		select {
		case w.listening <- addr:
		default:
		}
	}
}

// Listening delivers the listen address once the server logs "listening".
func (w *LogWatcher) Listening() <-chan string { return w.listening }

// Busy returns the number of lock-contention lines and the first few of them.
func (w *LogWatcher) Busy() (int, []string) {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.busy, append([]string(nil), w.busyLines...)
}

func listeningAddr(line string) (string, bool) {
	if !strings.Contains(line, `"listening"`) {
		return "", false
	}
	var entry struct {
		Msg  string `json:"msg"`
		Addr string `json:"addr"`
	}
	if err := json.Unmarshal([]byte(line), &entry); err != nil || entry.Msg != "listening" {
		return "", false
	}
	return entry.Addr, true
}
