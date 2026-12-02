package app_test

import (
	"bytes"
	"context"
	"database/sql"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/crypto"
	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/mail"
	"github.com/tumbleweedlabs/outpost/internal/mail/fakemail"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

// stallConn holds the first write that carries marker (an IMAP " FETCH " by
// default) once stall is armed, until the connection is closed: a sync stuck
// mid-command. The held write never reaches the server. onClose, when set,
// runs as Outpost closes the connection.
type stallConn struct {
	net.Conn
	marker  []byte
	stall   *atomic.Bool
	entered chan<- struct{}
	closed  chan struct{}
	once    sync.Once
	onClose func()
	held    atomic.Bool
}

func (c *stallConn) Write(p []byte) (int, error) {
	marker := c.marker
	if marker == nil {
		marker = []byte(" FETCH ")
	}
	if bytes.Contains(p, marker) && c.stall.CompareAndSwap(true, false) {
		c.held.Store(true)
		c.entered <- struct{}{}
		<-c.closed
		return 0, net.ErrClosed
	}
	return c.Conn.Write(p)
}

func (c *stallConn) Close() error {
	c.once.Do(func() {
		if c.onClose != nil {
			c.onClose()
		}
		close(c.closed)
	})
	return c.Conn.Close()
}

// stallingMailAccount is Alice's synced local-bridge Mail Account whose next
// FETCH can be made to hang until Outpost closes the connection.
type stallingMailAccount struct {
	f       isolationFixture
	fake    *fakemail.Server
	box     *fakemail.Account
	acct    mail.MailAccountResource
	stream  *mailSSEStream
	stall   atomic.Bool
	entered chan struct{}
}

func newStallingMailAccount(t *testing.T) *stallingMailAccount {
	t.Helper()
	fake, err := fakemail.Start(fakemail.Options{Hostnames: []string{"imap.example.test"}})
	if err != nil {
		t.Fatalf("fakemail.Start: %v", err)
	}
	t.Cleanup(func() { _ = fake.Close() })
	_, portStr, err := net.SplitHostPort(fake.PlainAddr())
	if err != nil {
		t.Fatal(err)
	}
	port, _ := strconv.Atoi(portStr)
	box, err := fake.AddAccount("alice@example.test", "sync-pw")
	if err != nil {
		t.Fatalf("AddAccount: %v", err)
	}
	if _, err := box.DeliverMessage("INBOX", fakemail.SeedMessage{
		From: "sender@example.test", To: []string{"alice@example.test"},
		Subject: "Initial message", Body: "Initial body", Date: time.Now().UTC().Add(-time.Hour),
	}); err != nil {
		t.Fatalf("DeliverMessage: %v", err)
	}

	s := &stallingMailAccount{fake: fake, box: box, entered: make(chan struct{}, 1)}
	baseNet := fake.ProviderNetwork(true, "imap.example.test")
	stallNet := baseNet
	stallNet.Dial = func(ctx context.Context, network, address string) (net.Conn, error) {
		conn, err := baseNet.Dial(ctx, network, address)
		if err != nil {
			return nil, err
		}
		return &stallConn{Conn: conn, stall: &s.stall, entered: s.entered, closed: make(chan struct{})}, nil
	}
	s.f = newIsolationFixture(t, testutil.WithProviderNetwork(stallNet))
	s.stream = openMailSSE(t, s.f, s.f.aliceCookie)
	s.acct = createMailAccountHTTP(t, s.f, s.f.aliceCookie, map[string]any{
		"name": "Bridge", "email": "alice@example.test",
		"imap_host": "127.0.0.1", "imap_port": port, "imap_security": "local_bridge",
		"imap_username": "alice@example.test", "imap_password": "sync-pw",
	})
	triggerMailSyncAndWaitSSE(t, s.f, s.stream, s.f.aliceCookie, s.acct.ID, "succeeded")
	return s
}

// syncStuckOn delivers a message and starts a sync that hangs fetching it.
func (s *stallingMailAccount) syncStuckOn(t *testing.T, subject string) {
	t.Helper()
	if _, err := s.box.DeliverMessage("INBOX", fakemail.SeedMessage{
		From: "sender@example.test", To: []string{"alice@example.test"},
		Subject: subject, Body: subject + " body", Date: time.Now().UTC(),
	}); err != nil {
		t.Fatalf("DeliverMessage: %v", err)
	}
	s.stall.Store(true)
	resp, body := doJSONReq(t, s.f.ti, http.MethodPost, mailAccountsPath+"/"+s.acct.ID+"/sync", nil, s.f.aliceCookie, sameOriginHeaders(s.f.ti))
	assertAccountStatus(t, resp, body, http.StatusAccepted, "")
	select {
	case <-s.entered:
	case <-t.Context().Done():
		t.Fatal("the sync never sent a FETCH")
	}
}

func cachedSubjectCount(t *testing.T, f isolationFixture, subject string) int {
	t.Helper()
	return queryCount(t, f.ti.DB.Reader(), `SELECT count(*) FROM mail_messages WHERE workspace_id = ? AND subject = ?`, f.alice.WorkspaceID, subject)
}

func setUserStatusHTTP(t *testing.T, f isolationFixture, userID, status string) {
	t.Helper()
	stepUpAccount(t, f.ti, f.adminCookie, isolationPassword)
	resp, body := doJSONReq(t, f.ti, http.MethodPatch, adminUserPath+"/"+userID, map[string]string{"status": status}, f.adminCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusOK, "")
}

// TestMailUserSuspendStopsSyncUntilReactivatedHTTP suspends Alice while her
// sync is stuck mid-FETCH. Suspension closes that connection and the sync
// ends without failing; while she is suspended the poller signs in to nothing;
// her cached mail stays; once she is active again the next poll syncs.
func TestMailUserSuspendStopsSyncUntilReactivatedHTTP(t *testing.T) {
	t.Parallel()
	s := newStallingMailAccount(t)
	f := s.f

	s.syncStuckOn(t, "Arrives after reactivation")
	setUserStatusHTTP(t, f, f.alice.ID, "suspended")
	// The stalled FETCH returns only when suspension closes its socket.
	waitForNoPendingJobs(t, f, mail.KindSyncAccount)
	if n := queryCount(t, f.ti.DB.Reader(), `SELECT count(*) FROM jobs WHERE workspace_id = ? AND kind = ? AND status = 'failed'`, f.alice.WorkspaceID, mail.KindSyncAccount); n != 0 {
		t.Fatalf("%d sync jobs failed on suspension, want them to end cleanly", n)
	}
	if _, err := s.box.WaitConnections(t.Context(), func(c fakemail.ConnStats) bool { return c.Open == 0 }); err != nil {
		t.Fatalf("connections stayed open after suspension: %v (stats=%+v)", err, s.box.Connections())
	}
	if cachedSubjectCount(t, f, "Initial message") != 1 {
		t.Fatal("suspension dropped cached mail")
	}

	// A poll while suspended signs in to nothing.
	logins := s.box.LoginAttempts()
	polls := countSucceededPollJobs(t, f)
	advanceAfterPollQueued(t, f, 16*time.Minute)
	waitForPollJobCount(t, f, polls+1)
	waitForNoPendingJobs(t, f, mail.KindSyncAccount)
	if got := s.box.LoginAttempts(); got != logins {
		t.Fatalf("a suspended User's account signed in %d more times", got-logins)
	}
	if cachedSubjectCount(t, f, "Arrives after reactivation") != 0 {
		t.Fatal("mail synced while the User was suspended")
	}

	setUserStatusHTTP(t, f, f.alice.ID, "active")
	polls = countSucceededPollJobs(t, f)
	advanceAfterPollQueued(t, f, 16*time.Minute)
	waitForPollJobCount(t, f, polls+1)
	waitForNoPendingJobs(t, f, mail.KindSyncAccount)
	if cachedSubjectCount(t, f, "Arrives after reactivation") != 1 {
		t.Fatal("sync did not resume after reactivation")
	}
}

// mailTablesWithWorkspace lists every mail_ table that has a workspace_id
// column, so a table added later is checked without editing this test.
func mailTablesWithWorkspace(t *testing.T, db *sql.DB) []string {
	t.Helper()
	rows, err := db.QueryContext(t.Context(), `
SELECT m.name FROM sqlite_master m
WHERE m.type = 'table' AND m.name LIKE 'mail\_%' ESCAPE '\'
  AND EXISTS (SELECT 1 FROM pragma_table_info(m.name) WHERE name = 'workspace_id')
ORDER BY m.name`)
	if err != nil {
		t.Fatal(err)
	}
	defer func() { _ = rows.Close() }()
	var names []string
	for rows.Next() {
		var n string
		if err := rows.Scan(&n); err != nil {
			t.Fatal(err)
		}
		names = append(names, n)
	}
	if err := rows.Err(); err != nil {
		t.Fatal(err)
	}
	if len(names) < 10 {
		t.Fatalf("found only %d mail tables with workspace_id: %v", len(names), names)
	}
	return names
}

func blobFilesUnder(t *testing.T, dir string) int {
	t.Helper()
	n := 0
	err := filepath.WalkDir(dir, func(_ string, d os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if !d.IsDir() {
			n++
		}
		return nil
	})
	if err != nil && !os.IsNotExist(err) {
		t.Fatal(err)
	}
	return n
}

// TestMailUserDeleteRemovesMailHTTP deletes Alice while her sync is stuck
// mid-FETCH. Her connection closes, and her mail cache, blobs, credentials
// and image sender allowlist are gone. Bob's mail is untouched.
func TestMailUserDeleteRemovesMailHTTP(t *testing.T) {
	t.Parallel()
	s := newStallingMailAccount(t)
	f := s.f

	bobBox, err := s.fake.AddAccount("bob@example.test", "bob-pw")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := bobBox.DeliverMessage("INBOX", fakemail.SeedMessage{
		From: "sender@example.test", To: []string{"bob@example.test"},
		Subject: "Bob keeps this", Body: "Bob body", Date: time.Now().UTC(),
	}); err != nil {
		t.Fatal(err)
	}
	_, portStr, _ := net.SplitHostPort(s.fake.PlainAddr())
	port, _ := strconv.Atoi(portStr)
	bobStream := openMailSSE(t, f, f.bobCookie)
	bobAcct := createMailAccountHTTP(t, f, f.bobCookie, map[string]any{
		"name": "Bob", "email": "bob@example.test",
		"imap_host": "127.0.0.1", "imap_port": port, "imap_security": "local_bridge",
		"imap_username": "bob@example.test", "imap_password": "bob-pw",
	})
	triggerMailSyncAndWaitSSE(t, f, bobStream, f.bobCookie, bobAcct.ID, "succeeded")
	allowRemoteImageSenderHTTP(t, f, f.aliceCookie, "samira@example.test", http.StatusCreated)

	reader := f.ti.DB.Reader()
	aliceBlobs := filepath.Join(f.ti.DataDir, "cache", "mail", f.alice.WorkspaceID)
	bobBlobs := filepath.Join(f.ti.DataDir, "cache", "mail", f.bob.WorkspaceID)
	if blobFilesUnder(t, aliceBlobs) == 0 || blobFilesUnder(t, bobBlobs) == 0 {
		t.Fatal("expected cached blob files for both Users before the delete")
	}
	if n := queryCount(t, reader, `SELECT count(*) FROM mail_remote_image_senders WHERE workspace_id = ?`, f.alice.WorkspaceID); n != 1 {
		t.Fatalf("image senders before delete = %d, want 1", n)
	}

	s.syncStuckOn(t, "Never cached")
	stepUpAccount(t, f.ti, f.adminCookie, isolationPassword)
	resp, body := doJSONReq(t, f.ti, http.MethodDelete, adminUserPath+"/"+f.alice.ID, nil, f.adminCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusNoContent, "")
	// The stalled FETCH returns only when the delete closes its socket.
	waitForNoPendingJobs(t, f, mail.KindSyncAccount)
	if _, err := s.box.WaitConnections(t.Context(), func(c fakemail.ConnStats) bool { return c.Open == 0 }); err != nil {
		t.Fatalf("Alice's connections stayed open after delete: %v (stats=%+v)", err, s.box.Connections())
	}

	for _, table := range mailTablesWithWorkspace(t, reader) {
		if n := queryCount(t, reader, `SELECT count(*) FROM `+table+` WHERE workspace_id = ?`, f.alice.WorkspaceID); n != 0 {
			t.Errorf("%s has %d rows for the deleted User", table, n)
		}
	}
	if n := blobFilesUnder(t, aliceBlobs); n != 0 {
		t.Errorf("%d blob files left for the deleted User", n)
	}
	if n := blobFilesUnder(t, bobBlobs); n == 0 {
		t.Error("deleting Alice removed Bob's blob files")
	}
	if n := queryCount(t, reader, `SELECT count(*) FROM mail_messages WHERE workspace_id = ? AND subject = 'Bob keeps this'`, f.bob.WorkspaceID); n != 1 {
		t.Errorf("Bob's cached mail = %d rows, want 1", n)
	}
	if n := queryCount(t, reader, `SELECT count(*) FROM mail_accounts WHERE workspace_id = ? AND credential_cipher <> ''`, f.bob.WorkspaceID); n != 1 {
		t.Errorf("Bob's credentials = %d, want 1", n)
	}
}

// TestMailMasterKeyRecoveryKeepsAccountsAndMailHTTP loses the Master Key
// under a synced password account. Recovery clears its unreadable password,
// keeps the account and its cached mail, and puts it in the reconnect-required
// state; Reconnect with the password brings it back.
func TestMailMasterKeyRecoveryKeepsAccountsAndMailHTTP(t *testing.T) {
	t.Parallel()
	s := newStallingMailAccount(t)
	f := s.f

	result, err := crypto.ResetUnreadableOffline(t.Context(), f.ti.DB, nil)
	if err != nil {
		t.Fatalf("ResetUnreadableOffline: %v", err)
	}
	if result.MailAccounts != 1 {
		t.Fatalf("recovery reset %d Mail Accounts, want 1", result.MailAccounts)
	}
	acct, _ := getMailAccountHTTP(t, f, s.acct.ID)
	if acct.State != "reauthorization_required" || acct.LastError == "" {
		t.Fatalf("account after recovery = %+v", acct)
	}
	if n := queryCount(t, f.ti.DB.Reader(), `SELECT count(*) FROM mail_accounts WHERE id = ? AND credential_cipher = ''`, s.acct.ID); n != 1 {
		t.Fatal("recovery left the unreadable credential in place")
	}
	if cachedSubjectCount(t, f, "Initial message") != 1 {
		t.Fatal("recovery dropped cached mail")
	}
	// Running recovery again changes nothing.
	again, err := crypto.ResetUnreadableOffline(t.Context(), f.ti.DB, nil)
	if err != nil || again.MailAccounts != 0 {
		t.Fatalf("second recovery = %+v, %v; want no Mail Accounts reset", again, err)
	}

	reconnectHTTP(t, f, s.acct.ID, map[string]any{"imap_password": "sync-pw"}, http.StatusOK, "")
	triggerMailSyncAndWaitSSE(t, f, s.stream, f.aliceCookie, s.acct.ID, "succeeded")
	if got, _ := getMailAccountHTTP(t, f, s.acct.ID); got.State == "reauthorization_required" || got.LastError != "" {
		t.Fatalf("account after Reconnect = %+v", got)
	}
}

// TestMailMasterKeyRecoveryClearsOAuthTokensHTTP loses the Master Key under
// a synced Google account with a sign-in still pending. Recovery clears the
// account's tokens and the pending grant, keeps the account and its mail, and
// Reconnect signs in again.
func TestMailMasterKeyRecoveryClearsOAuthTokensHTTP(t *testing.T) {
	t.Parallel()
	f := newMailOAuthFixture(t, "gmail", []string{fakemail.MechXOAuth2, fakemail.MechOAuthBearer}, false)
	if _, err := f.box.DeliverMessage("INBOX", fakemail.SeedMessage{
		From: "sender@example.test", To: []string{"alice@example.test"},
		Subject: "Kept through recovery", Body: "body", Date: time.Now().UTC(),
	}); err != nil {
		t.Fatal(err)
	}
	acct := f.addAccount(t)
	f.signIn(t, map[string]any{"provider": f.provider, "login_hint": "alice@example.test"})
	reader := f.ti.DB.Reader()
	if n := queryCount(t, reader, `SELECT count(*) FROM sync_oauth_grants`); n == 0 {
		t.Fatal("expected a pending sign-in grant before recovery")
	}

	result, err := crypto.ResetUnreadableOffline(t.Context(), f.ti.DB, nil)
	if err != nil {
		t.Fatalf("ResetUnreadableOffline: %v", err)
	}
	if result.MailAccounts != 1 {
		t.Fatalf("recovery reset %d Mail Accounts, want 1", result.MailAccounts)
	}
	if n := queryCount(t, reader, `SELECT count(*) FROM sync_oauth_grants`); n != 0 {
		t.Fatalf("%d sign-in grants left after recovery", n)
	}
	if n := queryCount(t, reader, `SELECT count(*) FROM mail_accounts WHERE id = ? AND credential_cipher = ''`, acct.ID); n != 1 {
		t.Fatal("recovery left the unreadable tokens in place")
	}
	got, _ := getMailAccountHTTP(t, f.isolationFixture, acct.ID)
	if got.State != "reauthorization_required" || got.AuthKind != "oauth" {
		t.Fatalf("account after recovery = %+v", got)
	}
	if cachedSubjectCount(t, f.isolationFixture, "Kept through recovery") != 1 {
		t.Fatal("recovery dropped cached mail")
	}

	// Recovery also cleared the application's secret; the Admin enters it
	// again before anyone can sign in.
	stepUpAccount(t, f.ti, f.adminCookie, isolationPassword)
	resp, body := doJSONReq(t, f.ti, http.MethodGet, "/api/v1/admin/sync/oauth-applications", nil, f.adminCookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	apps := decodeIsolation[struct {
		Items []httpapi.SyncOAuthApplication
	}](t, body).Items
	if len(apps) != 1 {
		t.Fatalf("OAuth applications = %+v, want one", apps)
	}
	app := apps[0]
	if app.ClientSecretSet {
		t.Fatalf("recovery kept an unreadable client secret: %+v", app)
	}
	headers := sameOriginHeaders(f.ti)
	headers["If-Match"] = app.ETag
	resp, body = doJSONReq(t, f.ti, http.MethodPut, "/api/v1/admin/sync/oauth-applications/"+f.appID, map[string]any{
		"provider": app.Provider, "name": app.Name, "authorization_url": app.AuthorizationURL,
		"token_url": app.TokenURL, "client_id": app.ClientID, "client_secret": "client secret", "scopes": app.Scopes,
	}, f.adminCookie, headers)
	assertAccountStatus(t, resp, body, http.StatusOK, "")

	location := f.signIn(t, map[string]any{"account_id": acct.ID, "login_hint": "alice@example.test"})
	if location.Query().Get("reconnected") != acct.ID {
		t.Fatalf("Reconnect sent Alice to %s", location)
	}
	f.waitSyncSucceeded(t)
	if got, _ := getMailAccountHTTP(t, f.isolationFixture, acct.ID); got.State == "reauthorization_required" || got.LastError != "" {
		t.Fatalf("account after Reconnect = %+v", got)
	}
}

// TestMailAccountRemovalClosesPOP3SessionBeforeDeletingHTTP removes a POP3
// account whose sync has sent DELE under an immediate retention and is about
// to send QUIT, which is what makes the server delete. Removal closes that
// session while the account's rows still exist, so QUIT never goes and the
// provider keeps the message.
func TestMailAccountRemovalClosesPOP3SessionBeforeDeletingHTTP(t *testing.T) {
	t.Parallel()
	fake, err := fakemail.Start(fakemail.Options{Hostnames: []string{"pop.example.test"}})
	if err != nil {
		t.Fatalf("fakemail.Start: %v", err)
	}
	t.Cleanup(func() { _ = fake.Close() })
	_, portStr, err := net.SplitHostPort(fake.POP3PlainAddr())
	if err != nil {
		t.Fatal(err)
	}
	port, _ := strconv.Atoi(portStr)
	box, err := fake.AddAccount("alice@example.test", "pop3-pw")
	if err != nil {
		t.Fatal(err)
	}
	box.DeliverPOP3Message(fakemail.SeedMessage{
		From: "sender@example.test", To: []string{"alice@example.test"},
		Subject: "Only copy", Body: "Keep me on the server.",
	})

	var (
		stall    atomic.Bool
		entered  = make(chan struct{}, 1)
		rowsLeft atomic.Int64
		f        isolationFixture
	)
	rowsLeft.Store(-1)
	baseNet := fake.ProviderNetwork(true, "pop.example.test")
	stallNet := baseNet
	stallNet.Dial = func(ctx context.Context, network, address string) (net.Conn, error) {
		conn, err := baseNet.Dial(ctx, network, address)
		if err != nil {
			return nil, err
		}
		c := &stallConn{Conn: conn, marker: []byte("QUIT"), stall: &stall, entered: entered, closed: make(chan struct{})}
		c.onClose = func() {
			if !c.held.Load() {
				return
			}
			var n int64
			if err := f.ti.DB.Reader().QueryRow(`SELECT count(*) FROM mail_accounts WHERE workspace_id = ?`, f.alice.WorkspaceID).Scan(&n); err != nil {
				n = -2
			}
			rowsLeft.Store(n)
		}
		return c, nil
	}
	f = newIsolationFixture(t, testutil.WithProviderNetwork(stallNet))
	stream := openMailSSE(t, f, f.aliceCookie)
	acct := createMailAccountHTTP(t, f, f.aliceCookie, map[string]any{
		"provider": "pop3", "name": "Alice POP3", "email": "alice@example.test",
		"imap_host": "127.0.0.1", "imap_port": port, "imap_security": "local_bridge",
		"imap_username": "alice@example.test", "imap_password": "pop3-pw",
	})
	triggerMailSyncAndWaitSSE(t, f, stream, f.aliceCookie, acct.ID, "succeeded")
	if n := cachedSubjectCount(t, f, "Only copy"); n != 1 {
		t.Fatalf("cached %d copies after the first sync, want 1", n)
	}

	headers := sameOriginHeaders(f.ti)
	headers["If-Match"] = acct.ETag
	resp, raw := doJSONReq(t, f.ti, http.MethodPatch, mailAccountsPath+"/"+acct.ID+"/pop3",
		map[string]any{"retention": "immediate", "retention_days": 30, "delete_on_empty_trash": false}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, raw, http.StatusOK, "")

	quitsBefore := countPOP3(fake.POP3Log(), "QUIT")
	stall.Store(true)
	resp, raw = doJSONReq(t, f.ti, http.MethodPost, mailAccountsPath+"/"+acct.ID+"/sync", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, raw, http.StatusAccepted, "")
	select {
	case <-entered:
	case <-t.Context().Done():
		t.Fatal("the sync never reached QUIT")
	}
	if err := fake.WaitPOP3Log(t.Context(), "DELE 1"); err != nil {
		t.Fatalf("the sync sent no DELE before QUIT: %v (log %v)", err, fake.POP3Log())
	}

	resp, raw = deleteMailAccountHTTP(t, f, f.aliceCookie, acct.ID, "")
	assertAccountStatus(t, resp, raw, http.StatusNoContent, "")

	if got := rowsLeft.Load(); got != 1 {
		t.Fatalf("mail_accounts rows when the POP3 session closed = %d, want 1 (closed before the delete)", got)
	}
	if msgs := box.POP3Messages(); len(msgs) != 1 {
		t.Fatalf("server keeps %d messages after removal, want 1", len(msgs))
	}
	if n := countPOP3(fake.POP3Log(), "QUIT"); n != quitsBefore {
		t.Fatalf("the server received QUIT during removal: %v", fake.POP3Log())
	}
	if n := queryCount(t, f.ti.DB.Reader(), `SELECT count(*) FROM mail_accounts WHERE id = ?`, acct.ID); n != 0 {
		t.Fatalf("mail_accounts rows after removal = %d, want 0", n)
	}
}

func countPOP3(log []string, line string) int {
	n := 0
	for _, l := range log {
		if l == line {
			n++
		}
	}
	return n
}
