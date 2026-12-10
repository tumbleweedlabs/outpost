package mail

import (
	"context"
	"errors"
	"fmt"
	"net"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/emersion/go-imap/v2"
	"github.com/emersion/go-imap/v2/imapclient"

	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/mail/fakemail"
)

func day(y int, m time.Month, d int) time.Time { return time.Date(y, m, d, 0, 0, 0, 0, time.UTC) }

// Each word, phrase and operator becomes its own IMAP search key holding the
// user's text as a value, never as command syntax.
func TestParseRemoteSearchTranslatesOperators(t *testing.T) {
	t.Parallel()
	from := func(v string) imap.SearchCriteriaHeaderField {
		return imap.SearchCriteriaHeaderField{Key: "From", Value: v}
	}
	toOrCc := func(v string) [2]imap.SearchCriteria {
		return [2]imap.SearchCriteria{
			{Header: []imap.SearchCriteriaHeaderField{{Key: "To", Value: v}}},
			{Header: []imap.SearchCriteriaHeaderField{{Key: "Cc", Value: v}}},
		}
	}
	withOne := func(v string) [2]imap.SearchCriteria {
		return [2]imap.SearchCriteria{
			{Header: []imap.SearchCriteriaHeaderField{from(v)}},
			{Or: [][2]imap.SearchCriteria{toOrCc(v)}},
		}
	}
	for _, tc := range []struct {
		query string
		want  imap.SearchCriteria
	}{
		{"trail notes", imap.SearchCriteria{Text: []string{"trail", "notes"}}},
		{"trail-notes", imap.SearchCriteria{Text: []string{"trail", "notes"}}},
		{`"trail notes"`, imap.SearchCriteria{Text: []string{"trail notes"}}},
		{`say") OR ALL (`, imap.SearchCriteria{Text: []string{"say", "OR", "ALL"}}},
		// IMAP matches substrings, so NOT TEXT "draft" would also drop mail
		// about "drafting" that local search keeps. Word and address
		// exclusions are left to local search.
		{"-draft budget", imap.SearchCriteria{Text: []string{"budget"}}},
		{`-"first draft" budget`, imap.SearchCriteria{Text: []string{"budget"}}},
		{"-from:bob budget", imap.SearchCriteria{Text: []string{"budget"}}},
		{"-to:bob budget", imap.SearchCriteria{Text: []string{"budget"}}},
		{"from:samira@studio.example", imap.SearchCriteria{Header: []imap.SearchCriteriaHeaderField{from("samira@studio.example")}}},
		{`from:"Samira Haddad"`, imap.SearchCriteria{Header: []imap.SearchCriteriaHeaderField{from("Samira Haddad")}}},
		{"to:bob", imap.SearchCriteria{Or: [][2]imap.SearchCriteria{toOrCc("bob")}}},
		{"with:quinn@harper.example", imap.SearchCriteria{Or: [][2]imap.SearchCriteria{withOne("quinn@harper.example")}}},
		{"with:quinn@harper.example with:pat@parks.example budget", imap.SearchCriteria{Text: []string{"budget"}, Or: [][2]imap.SearchCriteria{{
			{Or: [][2]imap.SearchCriteria{withOne("quinn@harper.example")}},
			{Or: [][2]imap.SearchCriteria{withOne("pat@parks.example")}},
		}}}},
		{"-with:quinn@harper.example budget", imap.SearchCriteria{Text: []string{"budget"}}},
		{"is:unread", imap.SearchCriteria{NotFlag: []imap.Flag{imap.FlagSeen}}},
		{"is:read", imap.SearchCriteria{Flag: []imap.Flag{imap.FlagSeen}}},
		{"-is:flagged", imap.SearchCriteria{Not: []imap.SearchCriteria{{Flag: []imap.Flag{imap.FlagFlagged}}}}},
		{"after:2026-01-10 before:2026-01-20", imap.SearchCriteria{Since: day(2026, 1, 9), Before: day(2026, 1, 21)}},
		{"-after:2026-01-10", imap.SearchCriteria{Before: day(2026, 1, 11)}},
		{"-before:2026-01-10", imap.SearchCriteria{Since: day(2026, 1, 9)}},
		{"maps has:attachment in:anywhere account:Work", imap.SearchCriteria{Text: []string{"maps"}}},
		{"maps has:attachments in:Work", imap.SearchCriteria{Text: []string{"maps"}}},
		{"maps -has:attachments -in:Work", imap.SearchCriteria{Text: []string{"maps"}}},
		{"is:sideways", imap.SearchCriteria{Text: []string{"is", "sideways"}}},
		{"café", imap.SearchCriteria{Text: []string{"café"}}},
	} {
		got, err := parseRemoteSearch(tc.query, time.UTC)
		if err != nil {
			t.Errorf("parseRemoteSearch(%q): %v", tc.query, err)
			continue
		}
		if !reflect.DeepEqual(got.criteria, tc.want) {
			t.Errorf("parseRemoteSearch(%q) = %+v, want %+v", tc.query, got.criteria, tc.want)
		}
	}
}

// Control characters never reach the server, even inside a phrase.
func TestParseRemoteSearchDropsControlCharacters(t *testing.T) {
	t.Parallel()
	got, err := parseRemoteSearch("\"trail\r\nA1 DELETE INBOX\x00\"", time.UTC)
	if err != nil {
		t.Fatal(err)
	}
	for _, s := range got.criteria.Text {
		if strings.ContainsAny(s, "\r\n\x00") {
			t.Fatalf("criteria text %q keeps a control character", s)
		}
	}
}

func TestParseRemoteSearchRejectsEmptyAndHugeQueries(t *testing.T) {
	t.Parallel()
	hyphenated := strings.TrimSuffix(strings.Repeat("word-", remoteSearchMaxTerms+1), "-")
	var withs strings.Builder
	for i := range remoteSearchMaxTerms + 1 {
		fmt.Fprintf(&withs, "with:p%d@example.test ", i)
	}
	for _, q := range []string{"", "!!!", "has:attachment", "has:attachments", "in:Work", "account:Work in:anywhere", "-draft -from:bob", "-with:bob@example.test", strings.Repeat("word ", remoteSearchMaxTerms+1), hyphenated, withs.String()} {
		if _, err := parseRemoteSearch(q, time.UTC); !errors.Is(err, ErrInvalidSearch) {
			t.Errorf("parseRemoteSearch(%q) err = %v, want ErrInvalidSearch", q, err)
		}
	}
}

// Huge, overlapping, reversed and dynamic UID ranges are normalized without
// expanding into memory and walked newest-first in bounded chunks.
func TestNormalizeUIDRangesAndChunkWalk(t *testing.T) {
	t.Parallel()
	data := &imap.SearchData{
		All: imap.UIDSet{
			{Start: 0, Stop: 5},                   // dynamic: skipped safely
			{Start: 10, Stop: 5},                  // reversed
			{Start: 1, Stop: 10_000_000},          // huge range
			{Start: 10_000_001, Stop: 10_000_002}, // adjacent
		},
	}
	ranges, total := normalizeUIDRanges(data)
	if total != 10_000_002 {
		t.Fatalf("total = %d, want 10000002", total)
	}
	if len(ranges) != 1 || ranges[0] != (imap.UIDRange{Start: 1, Stop: 10_000_002}) {
		t.Fatalf("ranges = %+v, want [{1 10000002}]", ranges)
	}
	chunks := 0
	var firstChunk []imap.UID
	err := forEachUIDChunkDesc(t.Context(), ranges, 4, func(chunk []imap.UID) (bool, error) {
		chunks++
		firstChunk = append([]imap.UID(nil), chunk...)
		return true, nil // stop after first chunk
	})
	if err != nil {
		t.Fatalf("forEachUIDChunkDesc: %v", err)
	}
	if chunks != 1 {
		t.Fatalf("chunks = %d, want 1", chunks)
	}
	want := []imap.UID{10_000_002, 10_000_001, 10_000_000, 9_999_999}
	if !reflect.DeepEqual(firstChunk, want) {
		t.Fatalf("firstChunk = %v, want %v", firstChunk, want)
	}
}

// Servers that reject a non-ASCII search with a tagged NO/BAD without
// BADCHARSET still give the user a hint to try plain English letters.
func TestRemoteSearchIMAPErrorHintsNonASCII(t *testing.T) {
	t.Parallel()
	utf8Criteria := &imap.SearchCriteria{Text: []string{"café"}}
	asciiCriteria := &imap.SearchCriteria{Text: []string{"cafe"}}

	status, _, ok := remoteSearchIMAPError(utf8Criteria, fmt.Errorf("%w INBOX: %w", errRemoteSearchCommand, &imap.Error{
		Type: imap.StatusResponseTypeNo, Code: imap.ResponseCodeBadCharset, Text: "unsupported",
	}))
	if !ok || status != RemoteSearchCharsetUnsupported {
		t.Fatalf("BADCHARSET = (%q, %v), want (%q, true)", status, ok, RemoteSearchCharsetUnsupported)
	}

	status, msg, ok := remoteSearchIMAPError(utf8Criteria, fmt.Errorf("%w INBOX: %w", errRemoteSearchCommand, &imap.Error{
		Type: imap.StatusResponseTypeNo, Text: "cannot search",
	}))
	if !ok || status != RemoteSearchFailed || !strings.Contains(msg, "plain English letters") {
		t.Fatalf("ambiguous non-ASCII NO = (%q, %q, %v), want failed with ASCII hint", status, msg, ok)
	}

	if _, _, ok := remoteSearchIMAPError(asciiCriteria, fmt.Errorf("%w INBOX: %w", errRemoteSearchCommand, &imap.Error{
		Type: imap.StatusResponseTypeNo, Text: "cannot search",
	})); ok {
		t.Fatal("ASCII NO should fall back to the generic failure message")
	}
}

// Even when the server's advertised size is 0, fetchRemoteBodies stops
// downloading once actual wire bytes exceed the remaining byte budget.
func TestFetchRemoteBodiesEnforcesByteBudget(t *testing.T) {
	t.Parallel()
	srv, err := fakemail.Start(fakemail.Options{EnablePlain: true})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = srv.Close() })
	acct, err := srv.AddAccount("alice@example.test", "pw")
	if err != nil {
		t.Fatal(err)
	}
	uid1, err := acct.DeliverMessage("INBOX", fakemail.SeedMessage{Subject: "First", Body: strings.Repeat("a", 400)})
	if err != nil {
		t.Fatal(err)
	}
	uid2, err := acct.DeliverMessage("INBOX", fakemail.SeedMessage{Subject: "Second", Body: strings.Repeat("b", 4000)})
	if err != nil {
		t.Fatal(err)
	}

	conn, err := net.Dial("tcp", srv.PlainAddr())
	if err != nil {
		t.Fatal(err)
	}
	client := imapclient.New(conn, nil)
	t.Cleanup(func() { _ = client.Close() })
	if err := client.Login("alice@example.test", "pw").Wait(); err != nil {
		t.Fatal(err)
	}
	if _, err := client.Select("INBOX", &imap.SelectOptions{ReadOnly: true}).Wait(); err != nil {
		t.Fatal(err)
	}

	// Budget fits the first message (~550 bytes) but not the second (~4150 bytes).
	budget := &remoteSearchBudget{messages: 10, bytes: 1500}
	reserved := map[imap.UID]int64{uid1: 0, uid2: 0}
	var stored []imap.UID
	svc := &Service{}
	err = svc.fetchRemoteBodies(client, conn, []imap.UID{uid1, uid2}, reserved, budget, func(uid imap.UID, _ []byte) error {
		stored = append(stored, uid)
		return nil
	})
	if !errors.Is(err, errRemoteBudgetExceeded) {
		t.Fatalf("fetchRemoteBodies err = %v, want errRemoteBudgetExceeded", err)
	}
	if !budget.limited {
		t.Fatal("budget.limited = false, want true")
	}
	if !reflect.DeepEqual(stored, []imap.UID{uid1}) {
		t.Fatalf("stored = %v, want only [%d]", stored, uid1)
	}
}

// If a concurrent sync resets a folder's UIDVALIDITY while a remote search
// was fetching headers, commitMessageBatch refuses to insert stale rows.
func TestCommitMessageBatchDropsStaleUIDValidity(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	store, err := db.Open(t.Context(), db.OpenOptions{DataDir: dir})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = store.Close() })
	if err := store.Migrate(t.Context()); err != nil {
		t.Fatal(err)
	}
	clk := clock.NewFake(time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC))
	svc, err := NewService(Options{Store: store, Clock: clk})
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = svc.Close() })
	now := db.FormatTime(clk.Now())
	userID := id.MustNew(id.PrefixUser)
	wsID := "wks_" + strings.TrimPrefix(userID, "usr_")
	acctID := id.MustNew(id.PrefixMailAccount)
	folderID := id.MustNew(id.PrefixMailFolder)
	if err := store.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		if _, err := q.InsertUser(ctx, sqlcgen.InsertUserParams{
			ID: userID, Email: "alice@example.test", Username: "alice", DisplayName: "Alice",
			Status: "active", CreatedAt: now, UpdatedAt: now,
		}); err != nil {
			return err
		}
		if _, err := q.InsertWorkspace(ctx, sqlcgen.InsertWorkspaceParams{
			ID: wsID, UserID: userID, CreatedAt: now,
		}); err != nil {
			return err
		}
		if _, err := q.CreateMailAccount(ctx, sqlcgen.CreateMailAccountParams{
			ID: acctID, WorkspaceID: wsID, Name: "Mail", Email: "alice@example.test",
			Color: "#3b82f6", Provider: "generic", Protocol: protocolIMAP, AuthKind: "password",
			ImapHost: "imap.example.test", ImapPort: 993, ImapSecurity: "tls",
			ImapUsername: "alice@example.test", State: "ready",
			CreatedAt: now, UpdatedAt: now,
		}); err != nil {
			return err
		}
		if _, err := q.UpsertMailFolderFromList(ctx, sqlcgen.UpsertMailFolderFromListParams{
			ID: folderID, WorkspaceID: wsID, MailAccountID: acctID, ImapName: "INBOX", DisplayName: "INBOX",
			Delimiter: "/", DetectedRole: "inbox", Selectable: true, CreatedAt: now, UpdatedAt: now,
		}); err != nil {
			return err
		}
		return q.UpdateMailFolderSyncState(ctx, sqlcgen.UpdateMailFolderSyncStateParams{
			Uidvalidity: 20, HighestModseq: 1, LastSyncedUid: 1, LastSyncedAt: now, UpdatedAt: now,
			WorkspaceID: wsID, ID: folderID,
		})
	}); err != nil {
		t.Fatal(err)
	}

	// Attempt to commit a stale generation (uidValidity 10) after sync moved to 20.
	_, err = svc.commitMessageBatch(t.Context(), wsID, acctID, folderID, false, false, false, time.Time{}, []stagedMessage{{
		uid: 1, uidValidity: 10, envelopeSubject: "Stale message",
		receivedAt: now, sentAt: now, sizeBytes: 128,
	}})
	if err != nil {
		t.Fatalf("commitMessageBatch: %v", err)
	}
	var count int
	if err := store.Reader().QueryRowContext(t.Context(),
		`SELECT count(*) FROM mail_messages WHERE workspace_id = ? AND folder_id = ?`, wsID, folderID).Scan(&count); err != nil {
		t.Fatal(err)
	}
	if count != 0 {
		t.Fatalf("stored messages = %d, want 0 after stale UIDVALIDITY", count)
	}
}
