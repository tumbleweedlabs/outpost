package loadgate

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

// LoadSize sets how much concurrent work the load phase does.
type LoadSize struct {
	ListWorkers   int
	SearchWorkers int
	Subscribers   int
	// MailMessages is how many new messages each mail sync round delivers.
	MailMessages int
	// MaxMailRounds caps the sync rounds run while the latency workers
	// gather their samples.
	MaxMailRounds int
	UploadBytes   int
	ChunkBytes    int
}

// DefaultLoadSize is the load a release candidate is held to.
func DefaultLoadSize() LoadSize {
	return LoadSize{
		ListWorkers:   4,
		SearchWorkers: 4,
		Subscribers:   8,
		MailMessages:  200,
		MaxMailRounds: 50,
		UploadBytes:   16 << 20,
		ChunkBytes:    4 << 20,
	}
}

// listPaths covers the static hot read endpoints exercised during the load
// phase. Date-anchored Calendar/Birthdays/Reminders routes and discovered
// dynamic endpoints (Rule-backed Mail View, POST /api/v1/notes/batch) are added
// alongside listPaths by buildListRequests.
var listPaths = []string{
	"/api/v1/drive/items?limit=100",
	"/api/v1/drive/items?recursive=true&limit=500",
	"/api/v1/mail/conversations?limit=50",
	"/api/v1/mail/messages?limit=50",
	"/api/v1/mail/views",
	"/api/v1/mail/views/notifications/conversations?limit=50",
	"/api/v1/mail/views/vip/conversations?limit=50",
	"/api/v1/notes?preview=true&limit=50",
	"/api/v1/calendar/events?limit=100",
	"/api/v1/contacts/index",
	"/api/v1/tasks?view=board&limit=200",
	"/api/v1/tasks/counts",
}

const (
	metricCalendarOccurrences1M  = "/api/v1/calendar/occurrences[1m]"
	metricCalendarOccurrences6M  = "/api/v1/calendar/occurrences[6m]"
	metricCalendarReminders      = "/api/v1/calendar/reminders"
	metricCalendarBirthdays      = "/api/v1/calendar/birthdays"
	metricMailRuleViewConvs      = "/api/v1/mail/views/{rule}/conversations"
	metricNotesBatch             = "POST /api/v1/notes/batch"
	maxLoadGateNotesBatchRequest = 50
)

type timedRequest struct {
	MetricKey string
	Method    string
	Path      string
	Body      []byte
}

func listMetricKey(rawPath string) string {
	base, rawQuery, hasQuery := strings.Cut(rawPath, "?")
	if !hasQuery {
		return base
	}
	q, err := url.ParseQuery(rawQuery)
	if err != nil {
		return base
	}
	switch base {
	case "/api/v1/drive/items":
		if q.Get("recursive") == "true" {
			return base + "?recursive=true"
		}
	case "/api/v1/notes":
		if q.Get("preview") == "true" {
			return base + "?preview=true"
		}
	case "/api/v1/tasks":
		if view := q.Get("view"); view != "" {
			return base + "?view=" + view
		}
	}
	return base
}

// HotEndpointKeys returns the canonical sorted list of hot read endpoint metric
// keys exercised by the load phase on a fully seeded Reference Workspace.
func HotEndpointKeys() []string {
	keys := make([]string, 0, len(listPaths)+6)
	for _, p := range listPaths {
		keys = append(keys, listMetricKey(p))
	}
	keys = append(keys,
		metricCalendarOccurrences1M,
		metricCalendarOccurrences6M,
		metricCalendarReminders,
		metricCalendarBirthdays,
		metricMailRuleViewConvs,
		metricNotesBatch,
	)
	slices.Sort(keys)
	return slices.Compact(keys)
}

func buildListRequests(ctx context.Context, c *Client, now time.Time) []timedRequest {
	reqs := make([]timedRequest, 0, len(listPaths)+6)
	for _, p := range listPaths {
		reqs = append(reqs, timedRequest{
			MetricKey: listMetricKey(p),
			Method:    http.MethodGet,
			Path:      p,
		})
	}

	nowUTC := now.UTC()
	monthStart := time.Date(nowUTC.Year(), nowUTC.Month(), 1, 0, 0, 0, 0, time.UTC)
	nextMonthStart := monthStart.AddDate(0, 1, 0)
	monthEndInclusive := nextMonthStart.AddDate(0, 0, -1)
	sixMonthStart := nowUTC.AddDate(0, 0, -183)
	sixMonthEnd := nowUTC.AddDate(0, 0, 183) // 366 days <= 370-day cap

	reqs = append(reqs,
		timedRequest{
			MetricKey: metricCalendarOccurrences1M,
			Method:    http.MethodGet,
			Path: fmt.Sprintf("/api/v1/calendar/occurrences?start=%s&end=%s&timezone=UTC&limit=200",
				monthStart.Format(time.DateOnly), nextMonthStart.Format(time.DateOnly)),
		},
		timedRequest{
			MetricKey: metricCalendarOccurrences6M,
			Method:    http.MethodGet,
			Path: fmt.Sprintf("/api/v1/calendar/occurrences?start=%s&end=%s&timezone=UTC&limit=1000",
				sixMonthStart.Format(time.DateOnly), sixMonthEnd.Format(time.DateOnly)),
		},
		timedRequest{
			MetricKey: metricCalendarReminders,
			Method:    http.MethodGet,
			Path: fmt.Sprintf("/api/v1/calendar/reminders?from=%s&through=%s&timezone=UTC",
				url.QueryEscape(nowUTC.Add(-15*time.Minute).Format(time.RFC3339)),
				url.QueryEscape(nowUTC.Add(45*time.Minute).Format(time.RFC3339))),
		},
		timedRequest{
			MetricKey: metricCalendarBirthdays,
			Method:    http.MethodGet,
			Path: fmt.Sprintf("/api/v1/calendar/birthdays?from=%s&to=%s&limit=200",
				monthStart.Format(time.DateOnly), monthEndInclusive.Format(time.DateOnly)),
		},
	)

	// Discover a seeded Rule-backed Mail View so hot view list coverage includes
	// rule-view scope queries.
	var viewsResp struct {
		Items []struct {
			ID   string `json:"id"`
			Kind string `json:"kind"`
		} `json:"items"`
	}
	if err := c.GetJSON(ctx, "/api/v1/mail/views", &viewsResp); err == nil {
		for _, v := range viewsResp.Items {
			if v.Kind == "rule" && v.ID != "" {
				reqs = append(reqs, timedRequest{
					MetricKey: metricMailRuleViewConvs,
					Method:    http.MethodGet,
					Path:      "/api/v1/mail/views/" + url.PathEscape(v.ID) + "/conversations?limit=50",
				})
				break
			}
		}
	}

	// Discover up to 50 Note IDs to benchmark POST /api/v1/notes/batch.
	var notesResp struct {
		Items []struct {
			ID string `json:"id"`
		} `json:"items"`
	}
	if err := c.GetJSON(ctx, fmt.Sprintf("/api/v1/notes?limit=%d", maxLoadGateNotesBatchRequest), &notesResp); err == nil && len(notesResp.Items) > 0 {
		ids := make([]string, 0, len(notesResp.Items))
		for _, item := range notesResp.Items {
			if item.ID != "" {
				ids = append(ids, item.ID)
			}
		}
		if len(ids) > 0 {
			if body, err := json.Marshal(map[string]any{"item_ids": ids}); err == nil {
				reqs = append(reqs, timedRequest{
					MetricKey: metricNotesBatch,
					Method:    http.MethodPost,
					Path:      "/api/v1/notes/batch",
					Body:      body,
				})
			}
		}
	}

	return reqs
}

var searchPaths = []string{
	"/api/v1/search?limit=5&q=",
	"/api/v1/mail/search?limit=50&q=",
	"/api/v1/drive/search?q=",
	"/api/v1/notes/search?q=",
	"/api/v1/calendar/search?q=",
	"/api/v1/contacts/search?q=",
	"/api/v1/tasks/search?q=",
}

// Words that occur throughout the seeded Reference Workspace.
var searchTerms = []string{"roadmap", "invoice", "deployment", "harbor", "apollo", "checklist", "meridian", "retention"}

// latencies collects timed requests by stable metric key.
type latencies struct {
	mu     sync.Mutex
	byPath map[string][]time.Duration
}

func (l *latencies) addKey(key string, d time.Duration) {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.byPath == nil {
		l.byPath = make(map[string][]time.Duration)
	}
	l.byPath[key] = append(l.byPath[key], d)
}

func (l *latencies) add(path string, d time.Duration) {
	if i := strings.IndexByte(path, '?'); i >= 0 {
		path = path[:i]
	}
	l.addKey(path, d)
}

func (l *latencies) count() int {
	l.mu.Lock()
	defer l.mu.Unlock()
	n := 0
	for _, samples := range l.byPath {
		n += len(samples)
	}
	return n
}

func (l *latencies) minSamplesFor(keys []string) int {
	if len(keys) == 0 {
		return 0
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	lowest := -1
	for _, k := range keys {
		n := len(l.byPath[k])
		if lowest < 0 || n < lowest {
			lowest = n
		}
	}
	return max(0, lowest)
}

func (l *latencies) summary() LatencySummary {
	l.mu.Lock()
	defer l.mu.Unlock()
	var all []time.Duration
	s := LatencySummary{
		EndpointP50:     make(map[string]float64, len(l.byPath)),
		EndpointP95:     make(map[string]float64, len(l.byPath)),
		EndpointMax:     make(map[string]float64, len(l.byPath)),
		EndpointSamples: make(map[string]int, len(l.byPath)),
	}
	for path, samples := range l.byPath {
		all = append(all, samples...)
		s.EndpointP50[path] = millis(Percentile(samples, 50))
		s.EndpointP95[path] = millis(Percentile(samples, 95))
		s.EndpointMax[path] = millis(Percentile(samples, 100))
		s.EndpointSamples[path] = len(samples)
	}
	s.Samples = len(all)
	s.P50MS = millis(Percentile(all, 50))
	s.P95MS = millis(Percentile(all, 95))
	s.MaxMS = millis(Percentile(all, 100))
	return s
}

// runLoad runs mail sync, a resumable upload, list and search traffic and
// several SSE subscribers at once, and records the outcome in r.
//
// The upload starts only once the Instance has accepted the first mail sync,
// and mail sync rounds keep going until the upload is done and the latency
// workers have minSamples each, so the two always overlap. A latency sample
// counts only when its request started while that load was running.
func runLoad(ctx context.Context, c *Client, fm *fakeMail, size LoadSize, minSamples, minEndpointSamples int, r *Results, say func(string, ...any)) {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	token := "lg" + randomHex(5)

	fan := newFanOut(size.Subscribers)
	for i := range size.Subscribers {
		if _, err := c.Subscribe(ctx, "/api/v1/events", fan.observe(i)); err != nil {
			r.FanOut.Error = fmt.Sprintf("subscriber %d: %v", i+1, err)
			return
		}
	}

	listReqs := buildListRequests(ctx, c, time.Now().UTC())
	listKeys := make([]string, 0, len(listReqs))
	for _, req := range listReqs {
		listKeys = append(listKeys, req.MetricKey)
	}

	var listLat, searchLat latencies
	var loading atomic.Bool
	loading.Store(true)
	var workers sync.WaitGroup
	for i := range size.ListWorkers {
		workers.Go(func() {
			for n := 0; ctx.Err() == nil && loading.Load(); n++ {
				req := listReqs[(i+n)%len(listReqs)]
				if d, err := c.TimedRequest(ctx, req.Method, req.Path, req.Body); err == nil {
					listLat.addKey(req.MetricKey, d)
				}
			}
		})
	}
	for i := range size.SearchWorkers {
		workers.Go(func() {
			for n := 0; ctx.Err() == nil && loading.Load(); n++ {
				p := searchPaths[(i+n)%len(searchPaths)] + searchTerms[(i*3+n)%len(searchTerms)]
				if d, err := c.Timed(ctx, p); err == nil {
					searchLat.add(p, d)
				}
			}
		})
	}

	var uploadDone atomic.Bool
	more := func() bool {
		if !uploadDone.Load() || listLat.count() < minSamples || searchLat.count() < minSamples {
			return true
		}
		return minEndpointSamples > 0 && listLat.minSamplesFor(listKeys) < minEndpointSamples
	}
	syncAccepted := make(chan struct{})
	mailDone := make(chan struct{})
	var mailStart, mailEnd, uploadStart, uploadEnd time.Time
	var uploadedID string
	var activities sync.WaitGroup
	activities.Go(func() {
		defer close(mailDone)
		r.MailSync, mailStart = mailSync(ctx, c, fm, token, size.MailMessages, size.MaxMailRounds, syncAccepted, more)
		mailEnd = time.Now()
		say("mail sync: %s%s", r.MailSync.Detail, r.MailSync.Error)
	})
	activities.Go(func() {
		defer uploadDone.Store(true)
		select {
		case <-syncAccepted:
		case <-mailDone:
			select {
			case <-syncAccepted:
			default:
				r.Upload = ActivityResult{Error: "skipped: mail sync never started"}
				return
			}
		}
		uploadStart = time.Now()
		r.Upload, uploadedID = resumableUpload(ctx, c, token, size.UploadBytes, size.ChunkBytes)
		uploadEnd = time.Now()
		say("upload: %s%s", r.Upload.Detail, r.Upload.Error)
	})
	activities.Wait()
	loading.Store(false)
	if !uploadStart.IsZero() && !mailStart.IsZero() {
		if overlap := minTime(mailEnd, uploadEnd).Sub(maxTime(mailStart, uploadStart)); overlap > 0 {
			r.ConcurrentMS = millis(overlap)
		}
	}

	if uploadedID != "" && r.MailSync.Error == "" {
		r.FanOut = fan.wait(ctx, uploadedID)
	} else {
		r.FanOut = ActivityResult{Error: "skipped: the upload or mail sync did not finish"}
	}
	say("fan-out: %s%s", r.FanOut.Detail, r.FanOut.Error)

	workers.Wait()
	r.List = listLat.summary()
	r.Search = searchLat.summary()
	say("list P95 %.1f ms over %d requests; search P95 %.1f ms over %d requests",
		r.List.P95MS, r.List.Samples, r.Search.P95MS, r.Search.Samples)
}

func minTime(a, b time.Time) time.Time {
	if a.Before(b) {
		return a
	}
	return b
}

func maxTime(a, b time.Time) time.Time {
	if a.After(b) {
		return a
	}
	return b
}

// mailSync runs sync rounds: each delivers count new messages to the fake
// mail server, asks the Instance to sync and waits, on SSE signals, until mail
// search finds every one of them. It closes accepted once the Instance has
// accepted the first sync, and starts another round while more reports true.
// It returns when the first sync was accepted.
func mailSync(ctx context.Context, c *Client, fm *fakeMail, token string, count, maxRounds int, accepted chan<- struct{}, more func() bool) (ActivityResult, time.Time) {
	var accounts struct {
		Items []struct {
			ID string `json:"id"`
		} `json:"items"`
	}
	if err := c.GetJSON(ctx, "/api/v1/mail/accounts", &accounts); err != nil {
		return ActivityResult{Error: "list mail accounts: " + err.Error()}, time.Time{}
	}
	if len(accounts.Items) == 0 {
		return ActivityResult{Error: "the seeded Workspace has no Mail Account"}, time.Time{}
	}
	accountID := accounts.Items[0].ID

	changed := make(chan struct{}, 1)
	if _, err := c.Subscribe(ctx, "/api/v1/events?pillars=mail", func(Event) {
		select {
		case changed <- struct{}{}:
		default:
		}
	}); err != nil {
		return ActivityResult{Error: "subscribe to mail events: " + err.Error()}, time.Time{}
	}

	var started time.Time
	var first time.Duration
	rounds := 0
	for rounds == 0 || (rounds < maxRounds && more()) {
		rounds++
		roundToken := fmt.Sprintf("%sx%d", token, rounds)
		now := time.Now().UTC()
		for i := range count {
			msg := map[string]any{
				"username": seedEmail,
				"mailbox":  "INBOX",
				"from":     "Load Gate <gate@example.test>",
				"to":       []string{seedEmail},
				"subject":  fmt.Sprintf("Load gate %s message %d", roundToken, i+1),
				"body":     fmt.Sprintf("Message %d of %d delivered by the release load gate (%s).", i+1, count, roundToken),
				"date":     now.Add(-time.Duration(count-i) * time.Second).Format(time.RFC3339),
			}
			if err := postControl(ctx, fm.ControlURL+"/messages", msg); err != nil {
				return ActivityResult{Error: fmt.Sprintf("round %d: deliver message %d to fakemail: %v", rounds, i+1, err)}, started
			}
		}
		roundStart := time.Now()
		if err := c.PostJSON(ctx, "/api/v1/mail/accounts/"+url.PathEscape(accountID)+"/sync", struct{}{}, nil, http.StatusAccepted); err != nil {
			return ActivityResult{Error: fmt.Sprintf("round %d: start mail sync: %v", rounds, err)}, started
		}
		if rounds == 1 {
			started = roundStart
			close(accepted)
		}
		for {
			var found struct {
				TotalCount int64 `json:"total_count"`
			}
			if err := c.GetJSON(ctx, "/api/v1/mail/search?limit=1&q="+roundToken, &found); err != nil {
				return ActivityResult{Error: fmt.Sprintf("round %d: search synced mail: %v", rounds, err)}, started
			}
			if found.TotalCount >= int64(count) {
				break
			}
			select {
			case <-changed:
			case <-ctx.Done():
				return ActivityResult{Error: fmt.Sprintf("round %d: only %d of %d new messages became searchable", rounds, found.TotalCount, count)}, started
			}
		}
		if rounds == 1 {
			first = time.Since(roundStart)
		}
	}
	return ActivityResult{Done: true, Detail: fmt.Sprintf("%d rounds of %d new messages synced and searchable (first round in %s)",
		rounds, count, first.Round(time.Millisecond))}, started
}

func postControl(ctx context.Context, endpoint string, body any) error {
	raw, err := json.Marshal(body)
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, endpoint, bytes.NewReader(raw))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusCreated {
		msg, _ := io.ReadAll(resp.Body)
		return fmt.Errorf("HTTP %d: %s", resp.StatusCode, snippet(msg))
	}
	return nil
}

var errInterrupted = errors.New("load gate cut the connection")

// cutReader yields n bytes of data and then fails, like a dropped connection.
type cutReader struct {
	data []byte
	n    int
}

func (r *cutReader) Read(p []byte) (int, error) {
	if r.n <= 0 {
		return 0, errInterrupted
	}
	k := copy(p, r.data[:min(len(r.data), r.n)])
	r.data, r.n = r.data[k:], r.n-k
	return k, nil
}

// resumableUpload sends a file over tus, cuts one chunk off halfway, recovers
// the saved offset with HEAD and finishes from there, then checks the stored
// bytes match.
func resumableUpload(ctx context.Context, c *Client, token string, size, chunk int) (ActivityResult, string) {
	fail := func(format string, args ...any) (ActivityResult, string) {
		return ActivityResult{Error: fmt.Sprintf(format, args...)}, ""
	}
	data := make([]byte, size)
	_, _ = rand.Read(data)
	name := "load-gate-" + token + ".bin"

	req, err := c.newRequest(ctx, http.MethodPost, "/api/v1/uploads", nil)
	if err != nil {
		return fail("%v", err)
	}
	req.Header.Set("Tus-Resumable", "1.0.0")
	req.Header.Set("Upload-Length", strconv.Itoa(size))
	req.Header.Set("Upload-Metadata", "filename "+base64.StdEncoding.EncodeToString([]byte(name)))
	req.Header.Set("Idempotency-Key", newUUID())
	resp, _, err := c.Send(req, http.StatusCreated)
	if err != nil {
		return fail("create upload: %v", err)
	}
	location := resp.Header.Get("Location")
	if location == "" {
		return fail("create upload: no Location header")
	}
	if u, err := url.Parse(location); err == nil {
		location = u.Path
	}

	patch := func(offset int, body io.Reader, length int) (*http.Response, error) {
		req, err := c.newRequest(ctx, http.MethodPatch, location, body)
		if err != nil {
			return nil, err
		}
		req.ContentLength = int64(length)
		req.Header.Set("Tus-Resumable", "1.0.0")
		req.Header.Set("Content-Type", "application/offset+octet-stream")
		req.Header.Set("Upload-Offset", strconv.Itoa(offset))
		return c.http.Do(req)
	}
	head := func() (int, error) {
		req, err := c.newRequest(ctx, http.MethodHead, location, nil)
		if err != nil {
			return 0, err
		}
		req.Header.Set("Tus-Resumable", "1.0.0")
		resp, _, err := c.Send(req)
		if err != nil {
			return 0, err
		}
		return strconv.Atoi(resp.Header.Get("Upload-Offset"))
	}

	offset, cutAt, resumedFrom, retries := 0, -1, -1, 0
	var itemID string
	for offset < size {
		end := min(size, offset+chunk)
		if cutAt < 0 && offset > 0 && end < size {
			// Drop the connection halfway through this chunk, then resume.
			cutAt = offset + (end-offset)/2
			resp, err := patch(offset, &cutReader{data: data[offset:end], n: cutAt - offset}, end-offset)
			if err == nil {
				resp.Body.Close()
				return fail("interrupted PATCH unexpectedly completed with HTTP %d", resp.StatusCode)
			}
			if ctx.Err() != nil {
				return fail("%v", ctx.Err())
			}
			if offset, err = head(); err != nil {
				return fail("recover offset after the cut: %v", err)
			}
			if offset > cutAt {
				return fail("server reports offset %d past the %d bytes it was sent", offset, cutAt)
			}
			resumedFrom = offset
			continue
		}
		resp, err := patch(offset, bytes.NewReader(data[offset:end]), end-offset)
		if err != nil {
			return fail("PATCH at %d: %v", offset, c.noteError("PATCH %s: %v", location, err))
		}
		body, _ := io.ReadAll(resp.Body)
		resp.Body.Close()
		switch {
		case resp.StatusCode == http.StatusNoContent:
			if offset, err = strconv.Atoi(resp.Header.Get("Upload-Offset")); err != nil {
				return fail("PATCH answered without Upload-Offset")
			}
			itemID = resp.Header.Get("X-Outpost-Item-Id")
		case resp.StatusCode == http.StatusConflict && strings.Contains(string(body), "upload_offset_mismatch") && retries < 2:
			// The cut request may still have been saving bytes; ask again.
			retries++
			if offset, err = head(); err != nil {
				return fail("recover offset after a mismatch: %v", err)
			}
		default:
			return fail("PATCH at %d: %v", offset, c.noteError("PATCH %s: HTTP %d: %s", location, resp.StatusCode, snippet(body)))
		}
	}
	if itemID == "" {
		return fail("the final PATCH did not name the stored item")
	}

	req, err = c.newRequest(ctx, http.MethodGet, "/api/v1/drive/items/"+url.PathEscape(itemID)+"/content", nil)
	if err != nil {
		return fail("%v", err)
	}
	_, stored, err := c.Send(req)
	if err != nil {
		return fail("download the uploaded file: %v", err)
	}
	if sha256.Sum256(stored) != sha256.Sum256(data) {
		return fail("stored file differs from what was uploaded (%d bytes stored, %d sent)", len(stored), size)
	}
	return ActivityResult{Done: true, Detail: fmt.Sprintf("%d MiB in %d MiB chunks, cut at byte %d, resumed from %d, stored bytes match",
		size>>20, chunk>>20, cutAt, resumedFrom)}, itemID
}

// fanOut tracks what each SSE subscriber has seen.
type fanOut struct {
	mu      sync.Mutex
	drive   []map[string]bool
	mail    []int
	resyncs int
	changed chan struct{}
}

func newFanOut(n int) *fanOut {
	f := &fanOut{drive: make([]map[string]bool, n), mail: make([]int, n), changed: make(chan struct{}, 1)}
	for i := range f.drive {
		f.drive[i] = make(map[string]bool)
	}
	return f
}

func (f *fanOut) observe(i int) func(Event) {
	return func(ev Event) {
		f.mu.Lock()
		switch ev.Name {
		case "item.changed":
			var change struct {
				Pillar     string `json:"pillar"`
				ResourceID string `json:"resource_id"`
			}
			if json.Unmarshal([]byte(ev.Data), &change) == nil {
				switch change.Pillar {
				case "drive":
					f.drive[i][change.ResourceID] = true
				case "mail":
					f.mail[i]++
				}
			}
		case "resync.required":
			f.resyncs++
		}
		f.mu.Unlock()
		select {
		case f.changed <- struct{}{}:
		default:
		}
	}
}

// missing lists subscribers that have not yet seen the upload and a mail change.
func (f *fanOut) missing(itemID string) []string {
	f.mu.Lock()
	defer f.mu.Unlock()
	var out []string
	for i := range f.drive {
		if !f.drive[i][itemID] {
			out = append(out, fmt.Sprintf("subscriber %d has not seen the upload", i+1))
		}
		if f.mail[i] == 0 {
			out = append(out, fmt.Sprintf("subscriber %d has not seen a mail change", i+1))
		}
	}
	return out
}

func (f *fanOut) wait(ctx context.Context, itemID string) ActivityResult {
	for {
		missing := f.missing(itemID)
		if len(missing) == 0 {
			f.mu.Lock()
			minMail := f.mail[0]
			for _, n := range f.mail {
				minMail = min(minMail, n)
			}
			resyncs := f.resyncs
			f.mu.Unlock()
			return ActivityResult{Done: true, Detail: fmt.Sprintf("all %d subscribers saw the upload and at least %d mail changes (%d resync signals)",
				len(f.drive), minMail, resyncs)}
		}
		select {
		case <-f.changed:
		case <-ctx.Done():
			return ActivityResult{Error: strings.Join(missing, "; ")}
		}
	}
}

func randomHex(n int) string {
	b := make([]byte, n)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}
