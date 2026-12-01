package mail

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"slices"
	"strings"
	"sync"
	"time"
	"unicode"

	"github.com/emersion/go-imap/v2"
	"github.com/emersion/go-imap/v2/imapclient"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/fts"
)

// A server search hydrates at most this many messages and this many bytes of
// message bodies per request, newest first in each folder. The rest stay on
// the server; a narrower search finds them.
const (
	remoteSearchMaxMessages = 50
	remoteSearchMaxBytes    = 128 << 20
	// remoteSearchTimeout bounds the whole request, every account included.
	remoteSearchTimeout = 2 * time.Minute
	// remoteSearchMaxTerms caps the search keys sent to the server.
	remoteSearchMaxTerms = 24
	// remoteSearchLookupChunk is how many matched UIDs are checked against
	// the local cache per query.
	remoteSearchLookupChunk = 500
)

// Per-account outcomes of a server search.
const (
	RemoteSearchSearched           = "searched"
	RemoteSearchFailed             = "failed"
	RemoteSearchAuthFailed         = "auth_failed"
	RemoteSearchCharsetUnsupported = "charset_unsupported"
)

// RemoteSearchParams is a server search request.
type RemoteSearchParams struct {
	Query    string
	Timezone string
}

// MailRemoteSearchAccount is one Mail Account's part of a server search.
type MailRemoteSearchAccount struct {
	AccountID   string `json:"account_id"`
	AccountName string `json:"account_name"`
	Status      string `json:"status" enum:"searched,failed,auth_failed,charset_unsupported" doc:"searched when every folder was searched; failed, auth_failed or charset_unsupported when the account could not be searched."`
	Matched     int    `json:"matched" doc:"Messages on this account's server that match."`
	Hydrated    int    `json:"hydrated" doc:"Matching messages copied into Outpost by this search."`
	Message     string `json:"message,omitempty" doc:"Why the account could not be searched, in plain words."`
}

// MailRemoteSearchResult is what a server search found and stored.
type MailRemoteSearchResult struct {
	Accounts     []MailRemoteSearchAccount `json:"accounts" nullable:"false"`
	Matched      int                       `json:"matched" doc:"Matching messages on the servers, across every account searched."`
	Hydrated     int                       `json:"hydrated" doc:"Matching messages copied into Outpost by this search. They now show in Email search results."`
	AlreadyLocal int                       `json:"already_local" doc:"Matching messages Outpost already held in full."`
	Limit        int                       `json:"limit" doc:"Most messages one server search copies into Outpost."`
	Limited      bool                      `json:"limited" doc:"True when more matches stayed on the server because of the limit. A narrower search finds them."`
}

// remoteSearchQuery is an Email search translated for IMAP SEARCH.
type remoteSearchQuery struct {
	criteria imap.SearchCriteria
	terms    int
	// scope holds only the account:, folder: and in: operators, which pick
	// the folders to search.
	scope mailSearchQuery
}

// parseRemoteSearch translates an Email search into IMAP SEARCH keys. Every
// piece of user text becomes a string value of a search key, which the IMAP
// client sends quoted or as a literal, so nothing typed can become part of
// the command. Words match anywhere in the message (TEXT), from: matches the
// From header, to: matches To or Cc, is: matches flags and before:/after:
// become dates. The server may match a little more than local search does
// (dates are widened by a day and has:attachment is left to local search);
// Email search runs again over the stored messages and applies the exact
// filters.
func parseRemoteSearch(raw string, loc *time.Location) (remoteSearchQuery, error) {
	var q remoteSearchQuery
	add := func(c imap.SearchCriteria, negated bool) {
		q.terms += max(1, len(c.Text))
		if negated {
			q.criteria.Not = append(q.criteria.Not, c)
			return
		}
		mergeSearchCriteria(&q.criteria, c)
	}
	for _, lex := range fts.Lex(raw) {
		if !lex.Quoted {
			if key, value, quoted, ok := fts.SplitOperator(lex.Text); ok {
				if c, handled := remoteOperator(&q, key, value, quoted, lex.Negated, loc); handled {
					if c != nil {
						add(*c, lex.Negated)
					}
					continue
				}
			}
		}
		if c, ok := remoteText(lex.Text, lex.Quoted); ok {
			add(c, lex.Negated)
		}
	}
	if q.terms == 0 {
		return q, fmt.Errorf("%w: add words, a sender, a recipient, a flag or a date to search the server", ErrInvalidSearch)
	}
	if q.terms > remoteSearchMaxTerms {
		return q, fmt.Errorf("%w: a server search takes at most %d words and filters", ErrInvalidSearch, remoteSearchMaxTerms)
	}
	return q, nil
}

// remoteOperator translates one operator. It returns handled=false for an
// operator it does not know, which is then searched as text, as local
// search does. A nil criteria with handled=true is an operator that only
// local search applies, or one that picks folders.
func remoteOperator(q *remoteSearchQuery, key, value string, quoted, negated bool, loc *time.Location) (*imap.SearchCriteria, bool) {
	lower := strings.ToLower(strings.TrimSpace(value))
	switch key {
	case "from", "to":
		v := cleanSearchText(value)
		if v == "" {
			return nil, false
		}
		if key == "from" {
			return &imap.SearchCriteria{Header: []imap.SearchCriteriaHeaderField{{Key: "From", Value: v}}}, true
		}
		return &imap.SearchCriteria{Or: [][2]imap.SearchCriteria{{
			{Header: []imap.SearchCriteriaHeaderField{{Key: "To", Value: v}}},
			{Header: []imap.SearchCriteriaHeaderField{{Key: "Cc", Value: v}}},
		}}}, true
	case "has":
		// IMAP has no attachment key; local search applies it.
		return nil, lower == "attachment" || lower == "attachments"
	case "is":
		switch lower {
		case "unread":
			return &imap.SearchCriteria{NotFlag: []imap.Flag{imap.FlagSeen}}, true
		case "read":
			return &imap.SearchCriteria{Flag: []imap.Flag{imap.FlagSeen}}, true
		case "flagged", "starred":
			return &imap.SearchCriteria{Flag: []imap.Flag{imap.FlagFlagged}}, true
		}
		return nil, false
	case "account", "folder", "in":
		return nil, q.scope.applyOperator(key, value, quoted, negated, loc)
	case "before", "after":
		day, ok := parseSearchDate(value, loc)
		if !ok {
			return nil, false
		}
		// IMAP compares dates only, in the server's own timezone, so widen
		// by a day each way and let local search apply the exact time.
		y, m, d := day.Date()
		date := time.Date(y, m, d, 0, 0, 0, 0, time.UTC)
		// after:D means on or after D; -after:D means before D. before:D
		// means before D; -before:D means on or after D.
		onOrAfter := (key == "after") != negated
		// The caller negates nothing for dates: the range is already flipped.
		q.terms++
		if onOrAfter {
			since := date.AddDate(0, 0, -1)
			if q.criteria.Since.IsZero() || since.After(q.criteria.Since) {
				q.criteria.Since = since
			}
		} else {
			before := date.AddDate(0, 0, 1)
			if q.criteria.Before.IsZero() || before.Before(q.criteria.Before) {
				q.criteria.Before = before
			}
		}
		return nil, true
	}
	return nil, false
}

// remoteText turns a word or "quoted phrase" into TEXT keys. A phrase is
// one key. A word is split where local search would split it, so
// "trail-notes" needs both "trail" and "notes", as it does locally.
func remoteText(text string, phrase bool) (imap.SearchCriteria, bool) {
	var parts []string
	if phrase {
		if p := cleanSearchText(text); p != "" {
			parts = []string{p}
		}
	} else {
		parts = strings.FieldsFunc(text, func(r rune) bool { return !unicode.IsLetter(r) && !unicode.IsNumber(r) })
	}
	if len(parts) == 0 {
		return imap.SearchCriteria{}, false
	}
	return imap.SearchCriteria{Text: parts}, true
}

// cleanSearchText drops control characters and collapses runs of spaces.
func cleanSearchText(s string) string {
	s = strings.Map(func(r rune) rune {
		if unicode.IsControl(r) {
			return ' '
		}
		return r
	}, s)
	return strings.Join(strings.Fields(s), " ")
}

func mergeSearchCriteria(dst *imap.SearchCriteria, c imap.SearchCriteria) {
	dst.Header = append(dst.Header, c.Header...)
	dst.Text = append(dst.Text, c.Text...)
	dst.Flag = append(dst.Flag, c.Flag...)
	dst.NotFlag = append(dst.NotFlag, c.NotFlag...)
	dst.Or = append(dst.Or, c.Or...)
	dst.Not = append(dst.Not, c.Not...)
}

// remoteSearchBudget is the per-request limit shared by every account.
type remoteSearchBudget struct {
	mu       sync.Mutex
	messages int
	bytes    int64
	limited  bool
}

func (b *remoteSearchBudget) takeMessage() bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.messages <= 0 {
		b.limited = true
		return false
	}
	b.messages--
	return true
}

func (b *remoteSearchBudget) takeBytes(n int64) bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	if n > b.bytes {
		b.limited = true
		return false
	}
	b.bytes -= n
	return true
}

func (b *remoteSearchBudget) deductBytes(n int64) {
	b.mu.Lock()
	b.bytes -= n
	if b.bytes < 0 {
		b.bytes = 0
	}
	b.mu.Unlock()
}

func (b *remoteSearchBudget) markLimited() {
	b.mu.Lock()
	b.limited = true
	b.mu.Unlock()
}

// SearchRemote runs an Email search on the mail servers of the Workspace's
// IMAP accounts and copies the matching messages Outpost does not hold in
// full into the local cache, where Email search then finds them. It
// searches the folders local search would: Trash and Spam only with
// in:anywhere, in:trash, in:spam or folder:.
func (s *Service) SearchRemote(ctx context.Context, workspaceID string, params RemoteSearchParams) (MailRemoteSearchResult, error) {
	result := MailRemoteSearchResult{Accounts: []MailRemoteSearchAccount{}, Limit: remoteSearchMaxMessages}
	tz := params.Timezone
	if tz == "" {
		tz = "UTC"
	}
	loc, err := time.LoadLocation(tz)
	if err != nil {
		return result, fmt.Errorf("%w: unknown timezone", ErrInvalidSearch)
	}
	query, err := parseRemoteSearch(strings.TrimSpace(params.Query), loc)
	if err != nil {
		return result, err
	}
	targets, err := s.remoteSearchTargets(ctx, workspaceID, query.scope)
	if err != nil {
		return result, err
	}
	if len(targets) == 0 {
		return result, nil
	}

	ctx, cancel := context.WithTimeout(ctx, remoteSearchTimeout)
	defer cancel()
	budget := &remoteSearchBudget{messages: remoteSearchMaxMessages, bytes: remoteSearchMaxBytes}
	outcomes := make([]remoteAccountOutcome, len(targets))
	var wg sync.WaitGroup
	for i, t := range targets {
		wg.Go(func() {
			outcomes[i] = s.searchAccountRemote(ctx, t, &query.criteria, budget)
		})
	}
	wg.Wait()
	for _, o := range outcomes {
		result.Accounts = append(result.Accounts, o.account)
		result.Matched += o.account.Matched
		result.Hydrated += o.account.Hydrated
		result.AlreadyLocal += o.alreadyLocal
	}
	result.Limited = budget.limited
	return result, nil
}

// remoteSearchTarget is one IMAP account and the folders to search in it,
// in the order sync visits them.
type remoteSearchTarget struct {
	acct    sqlcgen.GetMailAccountForSyncRow
	folders []sqlcgen.MailFolder
}

// remoteSearchTargets picks the Workspace's IMAP accounts and folders the
// query's account:, folder: and in: operators allow.
func (s *Service) remoteSearchTargets(ctx context.Context, workspaceID string, scope mailSearchQuery) ([]remoteSearchTarget, error) {
	sqlText := `
SELECT f.id, f.mail_account_id
FROM mail_folders f
JOIN mail_accounts a ON a.id = f.mail_account_id AND a.workspace_id = f.workspace_id
WHERE f.workspace_id = ? AND f.selectable = 1 AND a.protocol = ?`
	args := []any{workspaceID, protocolIMAP}
	for _, p := range scope.conditions() {
		sqlText += " AND " + p.sql
		args = append(args, p.args...)
	}
	wanted := map[string]map[string]bool{}
	var accountIDs []string
	err := s.store.ReadTxSQL(ctx, func(ctx context.Context, tx *sql.Tx) error {
		rows, err := tx.QueryContext(ctx, sqlText, args...)
		if err != nil {
			return fmt.Errorf("remote search folders: %w", err)
		}
		defer func() { _ = rows.Close() }()
		for rows.Next() {
			var folderID, accountID string
			if err := rows.Scan(&folderID, &accountID); err != nil {
				return err
			}
			if wanted[accountID] == nil {
				wanted[accountID] = map[string]bool{}
				accountIDs = append(accountIDs, accountID)
			}
			wanted[accountID][folderID] = true
		}
		return rows.Err()
	})
	if err != nil {
		return nil, err
	}
	var targets []remoteSearchTarget
	for _, accountID := range accountIDs {
		acct, err := s.store.Queries().GetMailAccountForSync(ctx, sqlcgen.GetMailAccountForSyncParams{WorkspaceID: workspaceID, ID: accountID})
		if errors.Is(err, sql.ErrNoRows) {
			continue
		}
		if err != nil {
			return nil, err
		}
		if acct.UserStatus != "active" {
			continue
		}
		all, err := s.store.Queries().ListMailFoldersForAccount(ctx, sqlcgen.ListMailFoldersForAccountParams{WorkspaceID: workspaceID, MailAccountID: accountID})
		if err != nil {
			return nil, err
		}
		t := remoteSearchTarget{acct: acct}
		for _, f := range orderFoldersForSync(all) {
			if wanted[accountID][f.ID] {
				t.folders = append(t.folders, f)
			}
		}
		targets = append(targets, t)
	}
	slices.SortStableFunc(targets, func(a, b remoteSearchTarget) int {
		return strings.Compare(strings.ToLower(a.acct.Name), strings.ToLower(b.acct.Name))
	})
	return targets, nil
}

type remoteAccountOutcome struct {
	account      MailRemoteSearchAccount
	alreadyLocal int
}

// remoteCandidate is a matching message Outpost does not hold in full.
// messageID is empty when Outpost has not stored the message at all.
type remoteCandidate struct {
	uid       imap.UID
	messageID string
	size      int64
}

type remoteFolderMatches struct {
	folder      sqlcgen.MailFolder
	uidValidity int64
	candidates  []remoteCandidate
	// more is set when matches beyond the per-request limit were left out.
	more bool
}

func (s *Service) searchAccountRemote(ctx context.Context, t remoteSearchTarget, criteria *imap.SearchCriteria, budget *remoteSearchBudget) remoteAccountOutcome {
	acct := t.acct
	out := remoteAccountOutcome{account: MailRemoteSearchAccount{AccountID: acct.ID, AccountName: acct.Name, Status: RemoteSearchSearched}}
	fail := func(status, message string) remoteAccountOutcome {
		out.account.Status, out.account.Message = status, message
		return out
	}
	if acct.CredentialCipher == "" || acct.State == "reauthorization_required" {
		return fail(RemoteSearchAuthFailed, "Sign-in to this account failed. Reconnect it in Settings.")
	}
	conn, err := s.openRemoteSearchConnection(ctx, acct)
	if errors.Is(err, ErrMailAuthFailed) {
		return fail(RemoteSearchAuthFailed, "Sign-in to this account failed. Reconnect it in Settings.")
	}
	if err != nil {
		s.logger.Warn("mail server search could not connect", "account_id", acct.ID, "error", err)
		return fail(RemoteSearchFailed, remoteSearchFailureMessage(ctx))
	}
	defer conn.close()

	matches, needsSync, err := s.remoteSearchFolders(ctx, conn, acct, t.folders, criteria, &out)
	if needsSync {
		// A folder was renumbered on the server; sync replaces its messages.
		if _, err := s.EnqueueAccountSync(context.WithoutCancel(ctx), acct.WorkspaceID, acct.UserID, acct.ID); err != nil {
			s.logger.Warn("mail server search could not queue a sync", "account_id", acct.ID, "error", err)
		}
	}
	if err != nil {
		var imapErr *imap.Error
		if errors.As(err, &imapErr) && imapErr.Code == imap.ResponseCodeBadCharset {
			return fail(RemoteSearchCharsetUnsupported, "This mail server can only search plain English letters and numbers.")
		}
		s.logger.Warn("mail server search failed", "account_id", acct.ID, "error", err)
		return fail(RemoteSearchFailed, remoteSearchFailureMessage(ctx))
	}
	for _, m := range matches {
		hydrated, err := s.hydrateRemoteMatches(ctx, conn, acct, m, budget)
		out.account.Hydrated += hydrated
		if err != nil {
			s.logger.Warn("mail server search could not copy messages", "account_id", acct.ID, "folder_id", m.folder.ID, "error", err)
			return fail(RemoteSearchFailed, remoteSearchFailureMessage(ctx))
		}
	}
	return out
}

func remoteSearchFailureMessage(ctx context.Context) string {
	if errors.Is(ctx.Err(), context.DeadlineExceeded) {
		return "The mail server took too long to answer."
	}
	return "Could not search this account's mail server."
}

// remoteSearchConn is the account's command connection while a server
// search runs.
type remoteSearchConn struct {
	client *imapclient.Client
	conn   net.Conn
	close  func()
}

func (c *remoteSearchConn) deadline(d time.Duration) {
	_ = c.conn.SetDeadline(time.Now().Add(d))
}

// openRemoteSearchConnection is the one place a server search connects to
// a mail server. It holds the account's command slot (the one on-demand
// body downloads use) until close runs, so a server search and opening an
// old message take turns rather than opening a connection each.
func (s *Service) openRemoteSearchConnection(ctx context.Context, acct sqlcgen.GetMailAccountForSyncRow) (*remoteSearchConn, error) {
	creds, err := s.AccountCredentials(ctx, acct.WorkspaceID, acct.UserID, acct.ID)
	if err != nil {
		return nil, err
	}
	unlock, err := s.lockAccountDownload(ctx, acct.ID)
	if err != nil {
		return nil, err
	}
	connectCtx, cancelConnect := context.WithTimeout(ctx, defaultIMAPConnectTimeout)
	client, conn, err := s.DialIMAP(connectCtx, IMAPConnectConfig{
		WorkspaceID: acct.WorkspaceID,
		AccountID:   acct.ID,
		Host:        acct.ImapHost,
		Port:        int(acct.ImapPort),
		Security:    acct.ImapSecurity,
		Username:    acct.ImapUsername,
		Password:    creds.IMAPPassword,
	})
	cancelConnect()
	if err != nil {
		unlock()
		return nil, err
	}
	stopWatch := cancelConnOnDone(ctx, conn)
	c := &remoteSearchConn{client: client, conn: conn}
	c.close = func() {
		c.deadline(5 * time.Second)
		_ = client.Logout().Wait()
		_ = client.Close()
		stopWatch()
		unlock()
	}
	c.deadline(defaultIMAPConnectTimeout)
	if err := client.Login(acct.ImapUsername, creds.IMAPPassword).Wait(); err != nil {
		_ = client.Close()
		stopWatch()
		unlock()
		var imapErr *imap.Error
		if errors.As(err, &imapErr) && imapErr.Type == imap.StatusResponseTypeNo {
			s.recordAccountSyncFailure(ctx, acct.WorkspaceID, acct.ID, "reauthorization_required", "auth_error", ErrMailAuthFailed.Error())
			return nil, ErrMailAuthFailed
		}
		return nil, err
	}
	return c, nil
}

// remoteSearchFolders runs UID SEARCH in each folder and sorts the matches
// into those Outpost holds in full and candidates to copy, newest first.
// Each folder keeps at most the per-request message limit of candidates,
// so a search that matches most of a mailbox stays small in memory.
func (s *Service) remoteSearchFolders(
	ctx context.Context,
	c *remoteSearchConn,
	acct sqlcgen.GetMailAccountForSyncRow,
	folders []sqlcgen.MailFolder,
	criteria *imap.SearchCriteria,
	out *remoteAccountOutcome,
) (_ []remoteFolderMatches, needsSync bool, _ error) {
	var matches []remoteFolderMatches
	for _, f := range folders {
		if err := ctx.Err(); err != nil {
			return nil, needsSync, err
		}
		c.deadline(defaultIMAPBatchTimeout)
		sel, err := c.client.Select(f.ImapName, &imap.SelectOptions{ReadOnly: true}).Wait()
		if err != nil {
			var imapErr *imap.Error
			if errors.As(err, &imapErr) && imapErr.Type == imap.StatusResponseTypeNo {
				// Gone or renamed on the server since the last sync.
				needsSync = true
				continue
			}
			return nil, needsSync, fmt.Errorf("examine %s: %w", f.ImapName, err)
		}
		uidValidity := int64(sel.UIDValidity)
		if f.Uidvalidity != 0 && f.Uidvalidity != uidValidity {
			needsSync = true
			continue
		}
		if sel.NumMessages == 0 {
			continue
		}
		data, err := c.client.UIDSearch(criteria, nil).Wait()
		if err != nil {
			return nil, needsSync, fmt.Errorf("search %s: %w", f.ImapName, err)
		}
		uids := data.AllUIDs()
		slices.Sort(uids)
		slices.Reverse(uids)
		out.account.Matched += len(uids)
		m := remoteFolderMatches{folder: f, uidValidity: uidValidity}
		for start := 0; start < len(uids); start += remoteSearchLookupChunk {
			if m.more {
				// Already confirmed there are older un-fetched matches beyond the limit.
				break
			}
			chunk := uids[start:min(start+remoteSearchLookupChunk, len(uids))]
			local, err := s.remoteSearchLocalState(ctx, acct.WorkspaceID, f.ID, uidValidity, chunk)
			if err != nil {
				return nil, needsSync, err
			}
			for _, uid := range chunk {
				row, ok := local[uid]
				if ok && row.bodyFetched {
					out.alreadyLocal++
					continue
				}
				if len(m.candidates) < remoteSearchMaxMessages {
					m.candidates = append(m.candidates, remoteCandidate{uid: uid, messageID: row.id, size: row.size})
				} else {
					m.more = true
				}
			}
		}
		if len(m.candidates) > 0 {
			matches = append(matches, m)
		}
	}
	return matches, needsSync, nil
}

type remoteLocalRow struct {
	id          string
	bodyFetched bool
	size        int64
}

// remoteSearchLocalState reads which of uids Outpost has stored in the
// folder under this UIDVALIDITY, and whether each has its body.
func (s *Service) remoteSearchLocalState(ctx context.Context, workspaceID, folderID string, uidValidity int64, uids []imap.UID) (map[imap.UID]remoteLocalRow, error) {
	out := make(map[imap.UID]remoteLocalRow, len(uids))
	if len(uids) == 0 {
		return out, nil
	}
	list := make([]int64, len(uids))
	for i, u := range uids {
		list[i] = int64(u)
	}
	encoded, err := json.Marshal(list)
	if err != nil {
		return nil, err
	}
	err = s.store.ReadTxSQL(ctx, func(ctx context.Context, tx *sql.Tx) error {
		rows, err := tx.QueryContext(ctx, `
SELECT uid, id, body_fetched, size_bytes FROM mail_messages
WHERE workspace_id = ? AND folder_id = ? AND uidvalidity = ? AND uid IN (SELECT value FROM json_each(?))`,
			workspaceID, folderID, uidValidity, string(encoded))
		if err != nil {
			return fmt.Errorf("remote search local state: %w", err)
		}
		defer func() { _ = rows.Close() }()
		for rows.Next() {
			var uid, fetched int64
			var r remoteLocalRow
			if err := rows.Scan(&uid, &r.id, &fetched, &r.size); err != nil {
				return err
			}
			r.bodyFetched = fetched == 1
			out[imap.UID(uid)] = r
		}
		return rows.Err()
	})
	return out, err
}

// noBodyCutoff makes fetchMessageBatch store headers only: no message is
// received after it.
var noBodyCutoff = time.Date(9999, 1, 1, 0, 0, 0, 0, time.UTC)

// hydrateRemoteMatches copies one folder's candidates into the cache, as
// far as the request's budget allows. Messages Outpost has not stored are
// stored first with their headers, the way sync stores them; then each
// body downloads and is stored on its message, which indexes it for
// search. It returns how many messages it added or completed.
func (s *Service) hydrateRemoteMatches(
	ctx context.Context,
	c *remoteSearchConn,
	acct sqlcgen.GetMailAccountForSyncRow,
	m remoteFolderMatches,
	budget *remoteSearchBudget,
) (int, error) {
	if m.more {
		budget.markLimited()
	}
	var take []remoteCandidate
	for _, cand := range m.candidates {
		if !budget.takeMessage() {
			break
		}
		take = append(take, cand)
	}
	if len(take) == 0 {
		return 0, nil
	}
	if err := ctx.Err(); err != nil {
		return 0, err
	}
	// The folder was examined earlier; a later search moved off it.
	c.deadline(defaultIMAPBatchTimeout)
	sel, err := c.client.Select(m.folder.ImapName, &imap.SelectOptions{ReadOnly: true}).Wait()
	if err != nil {
		return 0, fmt.Errorf("examine %s: %w", m.folder.ImapName, err)
	}
	if int64(sel.UIDValidity) != m.uidValidity {
		// Renumbered between the search and now; the next sync sorts it out.
		return 0, nil
	}

	added := map[imap.UID]bool{}
	var missing []imap.UID
	for _, cand := range take {
		if cand.messageID == "" {
			missing = append(missing, cand.uid)
		}
	}
	if len(missing) > 0 {
		bs, err := s.BlobStore()
		if err != nil {
			return 0, err
		}
		c.deadline(defaultIMAPBatchTimeout)
		staged, err := s.fetchMessageBatch(c.client, bs, acct.WorkspaceID, m.uidValidity, missing, noBodyCutoff)
		if err != nil {
			return 0, err
		}
		if err := s.commitMessageBatch(ctx, acct.WorkspaceID, acct.ID, m.folder.ID, false, staged); err != nil {
			return 0, err
		}
	}

	uids := make([]imap.UID, len(take))
	for i, cand := range take {
		uids[i] = cand.uid
	}
	local, err := s.remoteSearchLocalState(ctx, acct.WorkspaceID, m.folder.ID, m.uidValidity, uids)
	if err != nil {
		return 0, err
	}
	var want []imap.UID
	for _, cand := range take {
		row, ok := local[cand.uid]
		if !ok {
			// Expunged on the server, or a duplicate sync skips.
			continue
		}
		if cand.messageID == "" {
			added[cand.uid] = true
		}
		if row.bodyFetched {
			added[cand.uid] = true
			continue
		}
		if row.size > maxBlobDecompressedBytes || !budget.takeBytes(max(row.size, 0)) {
			continue
		}
		want = append(want, cand.uid)
	}
	if len(want) == 0 {
		return len(added), nil
	}

	var dones []func()
	defer func() {
		for _, d := range dones {
			d()
		}
	}()
	c.deadline(defaultIMAPBatchTimeout)
	_, err = s.fetchBodies(c.client, want, func(uid imap.UID, raw []byte) error {
		row := local[uid]
		if extra := int64(len(raw)) - max(row.size, 0); extra > 0 {
			budget.deductBytes(extra)
		}
		d, err := s.storeFetchedBodies(ctx, acct.WorkspaceID, acct.ID, m.folder.ID, []fetchedBody{{
			messageID: row.id, uidValidity: m.uidValidity, uid: int64(uid), raw: raw,
		}})
		if d != nil {
			dones = append(dones, d)
		}
		if err == nil {
			added[uid] = true
			c.deadline(defaultIMAPBatchTimeout)
		}
		return err
	})
	return len(added), err
}
