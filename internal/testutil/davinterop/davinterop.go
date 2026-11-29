// Package davinterop runs real DAV implementations for the interop test tier
// (make test-interop). Tests that use it carry the interop build tag, so the
// lean PR suite never starts a Radicale server or a vdirsyncer process.
//
// The tools come from scripts/interop/setup, which installs pinned, hashed
// releases into a virtual environment and prints its bin directory. Tests
// find it through OUTPOST_INTEROP_BIN.
package davinterop

import (
	"bytes"
	"context"
	"encoding/xml"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/netip"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/outbound"
)

// PublicIP is the public address a fake provider hostname resolves to (one
// of example.com's), so Outpost's outbound policy treats Radicale as a public
// server. Nothing ever dials it: Network sends those connections to Radicale.
const PublicIP = "93.184.216.34"

// Command builds a command for one of the pinned interop tools. It fails the
// test when OUTPOST_INTEROP_BIN is unset: an interop run that silently skips
// would look like a pass.
func Command(t testing.TB, ctx context.Context, tool string, args ...string) *exec.Cmd {
	t.Helper()
	dir := os.Getenv("OUTPOST_INTEROP_BIN")
	if dir == "" {
		t.Fatal("OUTPOST_INTEROP_BIN is not set. Run make test-interop, or export OUTPOST_INTEROP_BIN=$(scripts/interop/setup).")
	}
	cmd := exec.CommandContext(ctx, filepath.Join(dir, tool), args...)
	cmd.Env = append(os.Environ(), "PYTHONDONTWRITEBYTECODE=1", "PYTHONUNBUFFERED=1")
	cmd.WaitDelay = 10 * time.Second
	return cmd
}

// Radicale is one running Radicale server with its own users and storage.
type Radicale struct {
	// Addr is the loopback address Radicale listens on.
	Addr string
	// URL is http://Addr, for clients that may reach loopback directly.
	URL   string
	users map[string]string
	logs  *output
}

// output collects a process's log and reports when a marker line appears.
type output struct {
	mu     sync.Mutex
	buf    bytes.Buffer
	marker string
	seen   chan struct{}
	found  bool
}

func (o *output) Write(p []byte) (int, error) {
	o.mu.Lock()
	defer o.mu.Unlock()
	n, err := o.buf.Write(p)
	if !o.found && bytes.Contains(o.buf.Bytes(), []byte(o.marker)) {
		o.found = true
		close(o.seen)
	}
	return n, err
}

func (o *output) String() string {
	o.mu.Lock()
	defer o.mu.Unlock()
	return o.buf.String()
}

// StartRadicale starts Radicale with the given users (name to password) and
// waits until it logs that it is ready. Every user may read and write only
// their own collections. The server stops when the test ends.
func StartRadicale(t testing.TB, users map[string]string) *Radicale {
	t.Helper()
	dir := t.TempDir()
	var htpasswd strings.Builder
	for name, password := range users {
		fmt.Fprintf(&htpasswd, "%s:%s\n", name, password)
	}
	usersFile := filepath.Join(dir, "users")
	if err := os.WriteFile(usersFile, []byte(htpasswd.String()), 0o600); err != nil {
		t.Fatal(err)
	}
	// Radicale cannot take port 0, so pick a free port and try again if
	// another process takes it first.
	for attempt := 1; ; attempt++ {
		r, err := startRadicale(t, dir, usersFile, users)
		if err == nil {
			return r
		}
		if !errors.Is(err, errAddressInUse) || attempt == 5 {
			t.Fatal(err)
		}
	}
}

var errAddressInUse = errors.New("address already in use")

func startRadicale(t testing.TB, dir, usersFile string, users map[string]string) (*Radicale, error) {
	t.Helper()
	addr := freeAddress(t)
	config := filepath.Join(dir, "config")
	settings := fmt.Sprintf(`[server]
hosts = %s
[auth]
type = htpasswd
htpasswd_filename = %s
htpasswd_encryption = plain
[rights]
type = owner_only
[storage]
filesystem_folder = %s
[web]
type = none
[logging]
level = info
`, addr, usersFile, filepath.Join(dir, "collections"))
	if err := os.WriteFile(config, []byte(settings), 0o600); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(context.Background())
	logs := &output{marker: "Radicale server ready", seen: make(chan struct{})}
	cmd := Command(t, ctx, "radicale", "--config", config)
	cmd.Stdout, cmd.Stderr = logs, logs
	if err := cmd.Start(); err != nil {
		cancel()
		t.Fatalf("start Radicale: %v", err)
	}
	exited := make(chan struct{})
	go func() {
		_ = cmd.Wait()
		close(exited)
	}()
	stop := func() {
		cancel()
		<-exited
	}
	select {
	case <-logs.seen:
	case <-exited:
		cancel()
		if strings.Contains(logs.String(), "Address already in use") {
			return nil, errAddressInUse
		}
		return nil, fmt.Errorf("radicale exited before it was ready:\n%s", logs.String())
	case <-t.Context().Done():
		stop()
		return nil, fmt.Errorf("radicale was not ready before the test ended:\n%s", logs.String())
	}
	t.Cleanup(func() {
		stop()
		if t.Failed() {
			t.Logf("Radicale log:\n%s", logs.String())
		}
	})
	return &Radicale{Addr: addr, URL: "http://" + addr, users: users, logs: logs}, nil
}

func freeAddress(t testing.TB) string {
	t.Helper()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	addr := listener.Addr().String()
	if err := listener.Close(); err != nil {
		t.Fatal(err)
	}
	return addr
}

// Logs returns what Radicale has logged so far.
func (r *Radicale) Logs() string { return r.logs.String() }

// PublicURL is Radicale's address under host, a name that Network resolves to
// a public address so Outpost's outbound policy allows it.
func (r *Radicale) PublicURL(host string) string {
	_, port, _ := net.SplitHostPort(r.Addr)
	return "http://" + net.JoinHostPort(host, port)
}

// Network resolves host to PublicIP and sends connections for it to Radicale.
// Any other destination is refused.
func (r *Radicale) Network(host string) outbound.Network {
	_, port, _ := net.SplitHostPort(r.Addr)
	return outbound.Network{
		LookupIP: func(_ context.Context, _, name string) ([]netip.Addr, error) {
			if strings.TrimSuffix(name, ".") != host {
				return nil, &net.DNSError{Err: "no such host", Name: name, IsNotFound: true}
			}
			return []netip.Addr{netip.MustParseAddr(PublicIP)}, nil
		},
		Dial: func(ctx context.Context, network, address string) (net.Conn, error) {
			if address != net.JoinHostPort(PublicIP, port) {
				return nil, fmt.Errorf("unexpected provider dial to %s", address)
			}
			return (&net.Dialer{}).DialContext(ctx, network, r.Addr)
		},
	}
}

// Response is one reply from Radicale.
type Response struct {
	Status int
	Header http.Header
	Body   string
}

// ETag is the reply's entity tag.
func (r Response) ETag() string { return r.Header.Get("ETag") }

// Do sends one request to Radicale as user. The path is relative to the
// server root.
func (r *Radicale) Do(t testing.TB, user, method, path string, header map[string]string, body string) Response {
	t.Helper()
	req, err := http.NewRequestWithContext(t.Context(), method, r.URL+path, strings.NewReader(body))
	if err != nil {
		t.Fatal(err)
	}
	req.SetBasicAuth(user, r.users[user])
	for name, value := range header {
		req.Header.Set(name, value)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("%s %s: %v", method, path, err)
	}
	defer resp.Body.Close()
	var raw bytes.Buffer
	if _, err := raw.ReadFrom(resp.Body); err != nil {
		t.Fatal(err)
	}
	return Response{Status: resp.StatusCode, Header: resp.Header, Body: raw.String()}
}

func (r *Radicale) expect(t testing.TB, got Response, method, path string, want ...int) Response {
	t.Helper()
	for _, status := range want {
		if got.Status == status {
			return got
		}
	}
	t.Fatalf("%s %s: HTTP %d, want %v\n%s", method, path, got.Status, want, got.Body)
	return got
}

// MkCalendar creates a calendar collection at path (ending in /) with a
// display name, an Apple color and the given components, such as VEVENT.
func (r *Radicale) MkCalendar(t testing.TB, user, path, name, color string, components ...string) {
	t.Helper()
	var comps strings.Builder
	for _, component := range components {
		fmt.Fprintf(&comps, `<C:comp name="%s"/>`, component)
	}
	body := `<?xml version="1.0" encoding="utf-8"?>
<C:mkcalendar xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav" xmlns:A="http://apple.com/ns/ical/">
  <D:set><D:prop>
    <D:displayname>` + xmlText(name) + `</D:displayname>
    <A:calendar-color>` + xmlText(color) + `</A:calendar-color>
    <C:supported-calendar-component-set>` + comps.String() + `</C:supported-calendar-component-set>
  </D:prop></D:set>
</C:mkcalendar>`
	r.expect(t, r.Do(t, user, "MKCALENDAR", path, map[string]string{"Content-Type": "application/xml"}, body), "MKCALENDAR", path, http.StatusCreated)
}

// MkAddressBook creates an address book collection at path (ending in /).
func (r *Radicale) MkAddressBook(t testing.TB, user, path, name string) {
	t.Helper()
	body := `<?xml version="1.0" encoding="utf-8"?>
<D:mkcol xmlns:D="DAV:" xmlns:CR="urn:ietf:params:xml:ns:carddav">
  <D:set><D:prop>
    <D:resourcetype><D:collection/><CR:addressbook/></D:resourcetype>
    <D:displayname>` + xmlText(name) + `</D:displayname>
  </D:prop></D:set>
</D:mkcol>`
	r.expect(t, r.Do(t, user, "MKCOL", path, map[string]string{"Content-Type": "application/xml"}, body), "MKCOL", path, http.StatusCreated)
}

// Put stores data at path without a precondition and returns the new entity
// tag, as another client changing the object would.
func (r *Radicale) Put(t testing.TB, user, path, data string) string {
	t.Helper()
	contentType := "text/calendar; charset=utf-8"
	if strings.HasPrefix(data, "BEGIN:VCARD") {
		contentType = "text/vcard; charset=utf-8"
	}
	got := r.expect(t, r.Do(t, user, http.MethodPut, path, map[string]string{"Content-Type": contentType}, data),
		http.MethodPut, path, http.StatusCreated, http.StatusNoContent, http.StatusOK)
	return got.ETag()
}

// Get reads one object. ok is false when it does not exist.
func (r *Radicale) Get(t testing.TB, user, path string) (data, etag string, ok bool) {
	t.Helper()
	got := r.Do(t, user, http.MethodGet, path, nil, "")
	if got.Status == http.StatusNotFound {
		return "", "", false
	}
	r.expect(t, got, http.MethodGet, path, http.StatusOK)
	return got.Body, got.ETag(), true
}

// MustGet reads one object that must exist.
func (r *Radicale) MustGet(t testing.TB, user, path string) (data, etag string) {
	t.Helper()
	data, etag, ok := r.Get(t, user, path)
	if !ok {
		t.Fatalf("Radicale has nothing at %s", path)
	}
	return data, etag
}

// Delete removes an object or collection without a precondition.
func (r *Radicale) Delete(t testing.TB, user, path string) {
	t.Helper()
	r.expect(t, r.Do(t, user, http.MethodDelete, path, nil, ""), http.MethodDelete, path, http.StatusOK, http.StatusNoContent)
}

// Members lists the member names (the last path segment) of a collection.
func (r *Radicale) Members(t testing.TB, user, collection string) []string {
	t.Helper()
	got := r.expect(t, r.Do(t, user, "PROPFIND", collection, map[string]string{"Depth": "1", "Content-Type": "application/xml"},
		`<?xml version="1.0" encoding="utf-8"?><D:propfind xmlns:D="DAV:"><D:prop><D:getetag/></D:prop></D:propfind>`),
		"PROPFIND", collection, http.StatusMultiStatus)
	var multistatus struct {
		Responses []struct {
			Href string `xml:"href"`
		} `xml:"response"`
	}
	if err := xml.Unmarshal([]byte(got.Body), &multistatus); err != nil {
		t.Fatalf("PROPFIND %s: %v", collection, err)
	}
	var members []string
	for _, response := range multistatus.Responses {
		href := strings.TrimSuffix(response.Href, "/")
		if href == strings.TrimSuffix(collection, "/") {
			continue
		}
		members = append(members, href[strings.LastIndex(href, "/")+1:])
	}
	return members
}

func xmlText(s string) string {
	var b strings.Builder
	_ = xml.EscapeText(&b, []byte(s))
	return b.String()
}
