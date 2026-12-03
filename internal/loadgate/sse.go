package loadgate

import (
	"bufio"
	"io"
	"strings"
)

// Event is one Server-Sent Event frame.
type Event struct {
	ID   string
	Name string
	Data string
}

// ReadEvents parses an SSE stream and calls fn for each complete frame until
// the stream ends. Comment lines (keep-alive pings) are skipped; a frame with
// no explicit event name is reported as "message", as browsers do.
func ReadEvents(r io.Reader, fn func(Event)) error {
	scanner := bufio.NewScanner(r)
	scanner.Buffer(make([]byte, 64*1024), 4*1024*1024)
	var (
		ev      Event
		data    []string
		pending bool
	)
	flush := func() {
		if !pending {
			return
		}
		ev.Data = strings.Join(data, "\n")
		if ev.Name == "" {
			ev.Name = "message"
		}
		fn(ev)
		ev, data, pending = Event{}, nil, false
	}
	for scanner.Scan() {
		line := scanner.Text()
		if line == "" {
			flush()
			continue
		}
		if strings.HasPrefix(line, ":") {
			continue
		}
		field, value, _ := strings.Cut(line, ":")
		value = strings.TrimPrefix(value, " ")
		switch field {
		case "event":
			ev.Name = value
			pending = true
		case "data":
			data = append(data, value)
			pending = true
		case "id":
			ev.ID = value
			pending = true
		}
	}
	flush()
	return scanner.Err()
}
