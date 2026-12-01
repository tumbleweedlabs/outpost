package mail

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"slices"
	"strings"
	"time"

	"github.com/emersion/go-imap/v2"
	"github.com/emersion/go-imap/v2/imapclient"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	"github.com/tumbleweedlabs/outpost/internal/sse"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

const (
	// KindSyncInbox syncs a single Mail Account's INBOX on jobs.PoolIO.
	KindSyncInbox = "mail.sync_inbox"
	// KindPollAccounts checks due Mail Accounts on the Instance clock and enqueues sync jobs.
	KindPollAccounts = "maintenance.poll_mail_accounts"
	// KindStoreFlags writes local read/flag mutations back to the IMAP server via UID STORE.
	KindStoreFlags = "mail.store_flags"

	// DefaultPollInterval is the default scheduled INBOX poll interval when IDLE is inactive.
	DefaultPollInterval = 15 * time.Minute

	syncBatchSize             = 50
	defaultIMAPSyncTimeout    = 2 * time.Minute
	defaultIMAPCommandTimeout = 30 * time.Second
	maxFlagSyncIterations     = 5
)

type syncInboxPayload struct {
	AccountID string `json:"account_id"`
}

type storeFlagsPayload struct {
	MessageID string `json:"message_id"`
}

// registerSyncJobs binds Mail's INBOX sync, flag write-back, and periodic
// polling handlers onto mgr. Later Mail tickets add multi-folder sync, IDLE,
// drafts, Outbox, and Snooze jobs alongside these.
func (s *Service) registerSyncJobs(mgr *jobs.Manager) error {
	if mgr == nil {
		return nil
	}
	if err := mgr.Register(KindSyncInbox, jobs.PoolIO, s.runSyncInboxJob); err != nil {
		return err
	}
	if err := mgr.Register(KindStoreFlags, jobs.PoolIO, s.runStoreFlagsJob); err != nil {
		return err
	}
	if err := mgr.Register(KindPollAccounts, jobs.PoolMaintenance, s.runPollAccountsJob); err != nil {
		return err
	}
	return mgr.SchedulePeriodic(jobs.PeriodicSpec{
		Kind:        KindPollAccounts,
		Pool:        jobs.PoolMaintenance,
		Interval:    time.Minute,
		DedupeKey:   "periodic:" + KindPollAccounts,
		MaxAttempts: 1,
	})
}

// EnqueueAccountSync validates ownership and enqueues an immediate INBOX sync job
// for accountID in workspaceID.
func (s *Service) EnqueueAccountSync(ctx context.Context, workspaceID, userID, accountID string) (jobs.Job, error) {
	if !id.IsValid(id.PrefixMailAccount, accountID) {
		return jobs.Job{}, ErrAccountNotFound
	}
	if s.jobs == nil {
		return jobs.Job{}, errors.New("mail: job manager unavailable")
	}
	var job jobs.Job
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := ensureActiveWorkspaceTx(ctx, q, userID, workspaceID); err != nil {
			return err
		}
		if _, err := q.GetMailAccount(ctx, sqlcgen.GetMailAccountParams{
			WorkspaceID: workspaceID,
			ID:          accountID,
		}); errors.Is(err, sql.ErrNoRows) {
			return ErrAccountNotFound
		} else if err != nil {
			return err
		}
		var err error
		job, err = s.enqueueSyncInboxTx(ctx, q, workspaceID, accountID)
		return err
	})
	if err != nil {
		return jobs.Job{}, err
	}
	return job, nil
}

func (s *Service) enqueueSyncInboxTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, accountID string) (jobs.Job, error) {
	payload, err := json.Marshal(syncInboxPayload{AccountID: accountID})
	if err != nil {
		return jobs.Job{}, err
	}
	job, err := s.jobs.EnqueueTx(ctx, q, jobs.EnqueueInput{
		WorkspaceID: workspaceID,
		Pool:        jobs.PoolIO,
		Kind:        KindSyncInbox,
		DedupeKey:   KindSyncInbox + ":" + accountID,
		Payload:     payload,
		MaxAttempts: 1,
	})
	if err != nil {
		return jobs.Job{}, err
	}
	nowStr := db.FormatTime(s.clock.Now().UTC())
	if err := q.UpsertMailAccountSyncJob(ctx, sqlcgen.UpsertMailAccountSyncJobParams{
		MailAccountID: accountID,
		WorkspaceID:   workspaceID,
		JobID:         sql.NullString{String: job.ID, Valid: true},
		UpdatedAt:     nowStr,
	}); err != nil {
		return jobs.Job{}, err
	}
	return job, nil
}

func (s *Service) runPollAccountsJob(ctx context.Context, _ jobs.RunContext) error {
	return s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		rows, err := q.ListDueMailAccounts(ctx)
		if err != nil {
			return err
		}
		now := s.clock.Now().UTC()
		for _, row := range rows {
			intervalMins := row.PollIntervalMinutes
			if intervalMins <= 0 {
				intervalMins = int64(DefaultPollInterval / time.Minute)
			}
			dueBefore := db.FormatTime(now.Add(-time.Duration(intervalMins) * time.Minute))
			if row.LastAttemptAt != "" && row.LastAttemptAt > dueBefore {
				continue
			}
			if _, err := s.enqueueSyncInboxTx(ctx, q, row.WorkspaceID, row.ID); err != nil {
				return err
			}
		}
		return nil
	})
}

func (s *Service) runSyncInboxJob(ctx context.Context, rc jobs.RunContext) error {
	var payload syncInboxPayload
	if err := json.Unmarshal(rc.Job.Payload, &payload); err != nil || payload.AccountID == "" {
		return jobs.Permanent(errors.New("invalid mail sync job payload"))
	}

	acct, err := s.store.Queries().GetMailAccountForSync(ctx, sqlcgen.GetMailAccountForSyncParams{
		WorkspaceID: rc.Job.WorkspaceID,
		ID:          payload.AccountID,
	})
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	if acct.UserStatus != "active" || acct.CredentialCipher == "" {
		return nil
	}

	creds, err := s.AccountCredentials(ctx, acct.WorkspaceID, acct.UserID, acct.ID)
	if err != nil {
		if errors.Is(err, ErrMailAuthFailed) {
			s.recordAccountSyncFailure(ctx, acct.WorkspaceID, acct.ID, "reauthorization_required", "auth_error", ErrMailAuthFailed.Error())
			return jobs.Permanent(ErrMailAuthFailed)
		}
		s.recordAccountSyncFailure(ctx, acct.WorkspaceID, acct.ID, "error", "error", "Could not decrypt Mail Account credentials.")
		return err
	}

	if s.sse != nil {
		s.sse.PublishSyncStatus(acct.WorkspaceID, sse.SyncStatusEvent{
			Pillar:       "mail",
			ConnectionID: acct.ID,
			State:        "syncing",
		})
	}

	syncCtx, cancel := context.WithTimeout(ctx, defaultIMAPSyncTimeout)
	defer cancel()

	client, conn, err := s.DialIMAP(syncCtx, IMAPConnectConfig{
		Host:     acct.ImapHost,
		Port:     int(acct.ImapPort),
		Security: acct.ImapSecurity,
		Username: acct.ImapUsername,
		Password: creds.IMAPPassword,
	})
	if err != nil {
		s.recordAccountSyncFailure(ctx, acct.WorkspaceID, acct.ID, "error", "error", err.Error())
		return err
	}
	defer func() { _ = client.Close() }()

	if deadline, ok := syncCtx.Deadline(); ok {
		_ = conn.SetDeadline(deadline)
	}
	stopWatch := cancelConnOnDone(syncCtx, conn)
	defer stopWatch()

	if err := client.Login(acct.ImapUsername, creds.IMAPPassword).Wait(); err != nil {
		var imapErr *imap.Error
		if errors.As(err, &imapErr) && imapErr.Type == imap.StatusResponseTypeNo {
			s.recordAccountSyncFailure(ctx, acct.WorkspaceID, acct.ID, "reauthorization_required", "auth_error", ErrMailAuthFailed.Error())
			return jobs.Permanent(ErrMailAuthFailed)
		}
		classified := classifyDialError(err, acct.ImapSecurity == SecurityLocalBridge)
		s.recordAccountSyncFailure(ctx, acct.WorkspaceID, acct.ID, "error", "error", classified.Error())
		return classified
	}

	if err := s.syncAccountMailbox(syncCtx, client, acct, mailboxSyncSpec{
		IMAPName:    "INBOX",
		DisplayName: "Inbox",
		Delimiter:   "/",
		Role:        "inbox",
	}); err != nil {
		s.recordAccountSyncFailure(ctx, acct.WorkspaceID, acct.ID, "error", "error", err.Error())
		return err
	}

	_ = client.Logout().Wait()

	// Finalize account sync timestamp and emit a coalesced change + ready status.
	nowStr := db.FormatTime(s.clock.Now().UTC())
	var acctChange wsync.Change
	var changed bool
	if err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		fresh, err := q.GetMailAccountForSync(ctx, sqlcgen.GetMailAccountForSyncParams{
			WorkspaceID: acct.WorkspaceID,
			ID:          acct.ID,
		})
		if errors.Is(err, sql.ErrNoRows) || (err == nil && fresh.UserStatus != "active") {
			return nil
		}
		if err != nil {
			return err
		}
		if err := q.UpdateMailAccountSyncResult(ctx, sqlcgen.UpdateMailAccountSyncResultParams{
			State:        "ready",
			LastError:    "",
			LastSyncedAt: nowStr,
			UpdatedAt:    nowStr,
			WorkspaceID:  acct.WorkspaceID,
			ID:           acct.ID,
		}); err != nil {
			return err
		}
		if err := q.UpsertMailAccountSyncAttempt(ctx, sqlcgen.UpsertMailAccountSyncAttemptParams{
			MailAccountID: acct.ID,
			WorkspaceID:   acct.WorkspaceID,
			LastAttemptAt: nowStr,
			UpdatedAt:     nowStr,
		}); err != nil {
			return err
		}
		ch, err := wsync.AppendChangeTx(ctx, q, s.clock, wsync.AppendInput{
			WorkspaceID:  acct.WorkspaceID,
			Pillar:       "mail",
			ResourceType: "mail_account",
			ResourceID:   acct.ID,
			Op:           wsync.OpUpsert,
			ETag:         mailAccountETag(acct.ID, fresh.Version),
		})
		if err != nil {
			return err
		}
		acctChange = ch
		changed = true
		return nil
	}); err != nil {
		return err
	}

	if changed && s.syncSvc != nil {
		s.syncSvc.NotifyChange(acctChange)
	}
	if s.sse != nil {
		s.sse.PublishSyncStatus(acct.WorkspaceID, sse.SyncStatusEvent{
			Pillar:       "mail",
			ConnectionID: acct.ID,
			State:        "ready",
		})
	}
	return nil
}

// mailboxSyncSpec names one IMAP mailbox synced by syncAccountMailbox.
// Ticket #306 extends sync to loop over discovered folders using this same helper.
type mailboxSyncSpec struct {
	IMAPName    string
	DisplayName string
	Delimiter   string
	Role        string
}

type stagedMessage struct {
	uid             int64
	uidValidity     int64
	blob            BlobMeta
	parsed          ParsedMIME
	flags           []string
	isRead          bool
	isFlagged       bool
	isAnswered      bool
	isDraft         bool
	receivedAt      string
	sentAt          string
	sizeBytes       int64
	bodyStructJSON  string
	envelopeFrom    []MailAddress
	envelopeTo      []MailAddress
	envelopeCc      []MailAddress
	envelopeBcc     []MailAddress
	envelopeReplyTo []MailAddress
	envelopeSubject string
	envelopeMsgID   string
	envelopeInReply string
}

func (s *Service) syncAccountMailbox(ctx context.Context, client *imapclient.Client, acct sqlcgen.GetMailAccountForSyncRow, spec mailboxSyncSpec) error {
	selectData, err := client.Select(spec.IMAPName, nil).Wait()
	if err != nil {
		return fmt.Errorf("select %s: %w", spec.IMAPName, err)
	}
	uidValidity := int64(selectData.UIDValidity)

	folder, err := s.ensureMailFolder(ctx, acct.WorkspaceID, acct.ID, spec)
	if err != nil {
		return err
	}

	uidValidityChanged := folder.Uidvalidity != 0 && folder.Uidvalidity != uidValidity
	lastSyncedUID := folder.LastSyncedUid
	if uidValidityChanged {
		lastSyncedUID = 0
	}

	var uidsToFetch []imap.UID
	if selectData.NumMessages > 0 {
		searchData, err := client.UIDSearch(&imap.SearchCriteria{}, nil).Wait()
		if err != nil {
			return fmt.Errorf("uid search %s: %w", spec.IMAPName, err)
		}
		allUIDs := searchData.AllUIDs()
		slices.Sort(allUIDs)
		for _, u := range allUIDs {
			if uidValidityChanged || int64(u) > lastSyncedUID {
				uidsToFetch = append(uidsToFetch, u)
			}
		}
	}

	bs, err := s.BlobStore()
	if err != nil {
		return err
	}

	highestUID := lastSyncedUID
	for start := 0; start < len(uidsToFetch); start += syncBatchSize {
		end := min(start+syncBatchSize, len(uidsToFetch))
		batchUIDs := uidsToFetch[start:end]

		staged, err := s.fetchMessageBatch(client, bs, acct.WorkspaceID, uidValidity, batchUIDs)
		if err != nil {
			return err
		}
		for _, m := range staged {
			if m.uid > highestUID {
				highestUID = m.uid
			}
		}

		if err := s.commitMessageBatch(ctx, acct.WorkspaceID, acct.ID, folder.ID, uidValidity, highestUID, uidValidityChanged, staged); err != nil {
			return err
		}
	}

	nowStr := db.FormatTime(s.clock.Now().UTC())
	var folderChange wsync.Change
	var changed bool
	err = s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if uidValidityChanged {
			if err := q.DeleteMailMessagesForOldUIDValidity(ctx, sqlcgen.DeleteMailMessagesForOldUIDValidityParams{
				WorkspaceID: acct.WorkspaceID,
				FolderID:    folder.ID,
				Uidvalidity: uidValidity,
			}); err != nil {
				return err
			}
		}
		if err := q.UpdateMailFolderSyncState(ctx, sqlcgen.UpdateMailFolderSyncStateParams{
			Uidvalidity:   uidValidity,
			HighestModseq: int64(selectData.HighestModSeq),
			LastSyncedUid: highestUID,
			LastSyncedAt:  nowStr,
			UpdatedAt:     nowStr,
			WorkspaceID:   acct.WorkspaceID,
			ID:            folder.ID,
		}); err != nil {
			return err
		}
		if err := q.RefreshMailFolderCounts(ctx, sqlcgen.RefreshMailFolderCountsParams{
			UpdatedAt:   nowStr,
			WorkspaceID: acct.WorkspaceID,
			ID:          folder.ID,
		}); err != nil {
			return err
		}
		if len(uidsToFetch) > 0 || uidValidityChanged {
			ch, err := wsync.AppendChangeTx(ctx, q, s.clock, wsync.AppendInput{
				WorkspaceID:  acct.WorkspaceID,
				Pillar:       "mail",
				ResourceType: "mail_folder",
				ResourceID:   folder.ID,
				ParentID:     acct.ID,
				Op:           wsync.OpUpsert,
			})
			if err != nil {
				return err
			}
			folderChange = ch
			changed = true
		}
		return nil
	})
	if err != nil {
		return err
	}
	if changed && s.syncSvc != nil {
		s.syncSvc.NotifyChange(folderChange)
	}
	return nil
}

func (s *Service) ensureMailFolder(ctx context.Context, workspaceID, accountID string, spec mailboxSyncSpec) (sqlcgen.MailFolder, error) {
	existing, err := s.store.Queries().GetMailFolderByIMAPName(ctx, sqlcgen.GetMailFolderByIMAPNameParams{
		WorkspaceID:   workspaceID,
		MailAccountID: accountID,
		ImapName:      spec.IMAPName,
	})
	if err == nil {
		return existing, nil
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return sqlcgen.MailFolder{}, err
	}

	folderID, err := id.New(id.PrefixMailFolder)
	if err != nil {
		return sqlcgen.MailFolder{}, err
	}
	nowStr := db.FormatTime(s.clock.Now().UTC())
	var created sqlcgen.MailFolder
	err = s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		row, err := q.UpsertMailFolder(ctx, sqlcgen.UpsertMailFolderParams{
			ID:            folderID,
			WorkspaceID:   workspaceID,
			MailAccountID: accountID,
			ImapName:      spec.IMAPName,
			DisplayName:   spec.DisplayName,
			Delimiter:     spec.Delimiter,
			Role:          spec.Role,
			CreatedAt:     nowStr,
			UpdatedAt:     nowStr,
		})
		if err != nil {
			return err
		}
		created = row
		return nil
	})
	return created, err
}

func (s *Service) fetchMessageBatch(
	client *imapclient.Client,
	bs *BlobStore,
	workspaceID string,
	uidValidity int64,
	uids []imap.UID,
) ([]stagedMessage, error) {
	var uidSet imap.UIDSet
	for _, u := range uids {
		uidSet.AddNum(u)
	}

	bodySection := &imap.FetchItemBodySection{Peek: true}
	fetchCmd := client.Fetch(uidSet, &imap.FetchOptions{
		UID:           true,
		Flags:         true,
		Envelope:      true,
		InternalDate:  true,
		RFC822Size:    true,
		BodyStructure: &imap.FetchItemBodyStructure{Extended: true},
		BodySection:   []*imap.FetchItemBodySection{bodySection},
	})

	staged := make([]stagedMessage, 0, len(uids))
	for {
		msg := fetchCmd.Next()
		if msg == nil {
			break
		}
		var (
			uid          imap.UID
			flags        []imap.Flag
			env          *imap.Envelope
			internalDate time.Time
			rfc822Size   int64
			bodyStruct   imap.BodyStructure
			rawBytes     []byte
		)
		for {
			item := msg.Next()
			if item == nil {
				break
			}
			switch data := item.(type) {
			case imapclient.FetchItemDataUID:
				uid = data.UID
			case imapclient.FetchItemDataFlags:
				flags = data.Flags
			case imapclient.FetchItemDataEnvelope:
				env = data.Envelope
			case imapclient.FetchItemDataInternalDate:
				internalDate = data.Time
			case imapclient.FetchItemDataRFC822Size:
				rfc822Size = data.Size
			case imapclient.FetchItemDataBodyStructure:
				bodyStruct = data.BodyStructure
			case imapclient.FetchItemDataBodySection:
				if data.Literal != nil {
					b, err := io.ReadAll(io.LimitReader(data.Literal, maxBlobDecompressedBytes))
					if err != nil {
						_ = fetchCmd.Close()
						return nil, fmt.Errorf("read fetched message body uid %d: %w", uid, err)
					}
					rawBytes = b
				}
			}
		}
		if uid == 0 {
			continue
		}

		blobMeta, err := bs.Put(workspaceID, rawBytes)
		if err != nil {
			_ = fetchCmd.Close()
			return nil, err
		}

		parsed, _ := ParseMIME(rawBytes)

		flagStrs := make([]string, 0, len(flags))
		var isRead, isFlagged, isAnswered, isDraft bool
		for _, f := range flags {
			fs := string(f)
			flagStrs = append(flagStrs, fs)
			switch {
			case strings.EqualFold(fs, string(imap.FlagSeen)):
				isRead = true
			case strings.EqualFold(fs, string(imap.FlagFlagged)):
				isFlagged = true
			case strings.EqualFold(fs, string(imap.FlagAnswered)):
				isAnswered = true
			case strings.EqualFold(fs, string(imap.FlagDraft)):
				isDraft = true
			}
		}
		slices.Sort(flagStrs)

		receivedTime := internalDate.UTC()
		if receivedTime.IsZero() && !parsed.Date.IsZero() {
			receivedTime = parsed.Date.UTC()
		}
		if receivedTime.IsZero() && env != nil && !env.Date.IsZero() {
			receivedTime = env.Date.UTC()
		}
		if receivedTime.IsZero() {
			receivedTime = s.clock.Now().UTC()
		}

		sentTime := parsed.Date.UTC()
		if sentTime.IsZero() && env != nil && !env.Date.IsZero() {
			sentTime = env.Date.UTC()
		}
		if sentTime.IsZero() {
			sentTime = receivedTime
		}

		sizeBytes := rfc822Size
		if sizeBytes <= 0 {
			sizeBytes = int64(len(rawBytes))
		}

		sm := stagedMessage{
			uid:            int64(uid),
			uidValidity:    uidValidity,
			blob:           blobMeta,
			parsed:         parsed,
			flags:          flagStrs,
			isRead:         isRead,
			isFlagged:      isFlagged,
			isAnswered:     isAnswered,
			isDraft:        isDraft,
			receivedAt:     db.FormatTime(receivedTime),
			sentAt:         sentTime.Format(time.RFC3339),
			sizeBytes:      sizeBytes,
			bodyStructJSON: encodeBodyStructure(bodyStruct),
		}
		if env != nil {
			sm.envelopeFrom = convertIMAPAddresses(env.From)
			sm.envelopeTo = convertIMAPAddresses(env.To)
			sm.envelopeCc = convertIMAPAddresses(env.Cc)
			sm.envelopeBcc = convertIMAPAddresses(env.Bcc)
			sm.envelopeReplyTo = convertIMAPAddresses(env.ReplyTo)
			sm.envelopeSubject = strings.TrimSpace(env.Subject)
			sm.envelopeMsgID = trimAngleBrackets(env.MessageID)
			if len(env.InReplyTo) > 0 {
				sm.envelopeInReply = trimAngleBrackets(env.InReplyTo[0])
			}
		}
		staged = append(staged, sm)
	}
	if err := fetchCmd.Close(); err != nil {
		return nil, fmt.Errorf("imap fetch close: %w", err)
	}
	return staged, nil
}

func (s *Service) commitMessageBatch(
	ctx context.Context,
	workspaceID, accountID, folderID string,
	uidValidity, highestUID int64,
	uidValidityChanged bool,
	batch []stagedMessage,
) error {
	if len(batch) == 0 {
		return nil
	}
	nowStr := db.FormatTime(s.clock.Now().UTC())
	return s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		acct, err := q.GetMailAccountForSync(ctx, sqlcgen.GetMailAccountForSyncParams{
			WorkspaceID: workspaceID,
			ID:          accountID,
		})
		if errors.Is(err, sql.ErrNoRows) || (err == nil && acct.UserStatus != "active") {
			return nil
		}
		if err != nil {
			return err
		}

		for _, m := range batch {
			if err := q.UpsertMailBlob(ctx, sqlcgen.UpsertMailBlobParams{
				WorkspaceID:     workspaceID,
				Sha256:          m.blob.SHA256,
				RawBytes:        m.blob.RawBytes,
				CompressedBytes: m.blob.CompressedBytes,
				Pinned:          0,
				LastAccessedAt:  nowStr,
				CreatedAt:       nowStr,
			}); err != nil {
				return err
			}

			msgIDHeader := firstNonEmpty(m.parsed.MessageID, m.envelopeMsgID)
			inReplyTo := firstNonEmpty(m.parsed.InReplyTo, m.envelopeInReply)

			var stableID string
			if uidValidityChanged && msgIDHeader != "" {
				foundID, findErr := q.FindMailMessageIDByMatch(ctx, sqlcgen.FindMailMessageIDByMatchParams{
					WorkspaceID:     workspaceID,
					MailAccountID:   accountID,
					FolderID:        folderID,
					MessageIDHeader: msgIDHeader,
					RawBlobSha256:   m.blob.SHA256,
				})
				if findErr == nil && foundID != "" {
					stableID = foundID
				}
			}
			if stableID == "" {
				var err error
				stableID, err = id.New(id.PrefixMessage)
				if err != nil {
					return err
				}
			}

			fromList := pickAddresses(m.parsed.From, m.envelopeFrom)
			toList := pickAddresses(m.parsed.To, m.envelopeTo)
			ccList := pickAddresses(m.parsed.Cc, m.envelopeCc)
			bccList := pickAddresses(m.parsed.Bcc, m.envelopeBcc)
			replyToList := pickAddresses(m.parsed.ReplyTo, m.envelopeReplyTo)
			subject := firstNonEmpty(m.parsed.Subject, m.envelopeSubject)

			var fromName, fromAddr string
			if len(fromList) > 0 {
				fromName = fromList[0].Name
				fromAddr = fromList[0].Address
			}

			refs := m.parsed.References
			if refs == nil {
				refs = []string{}
			}
			atts := m.parsed.Attachments
			if atts == nil {
				atts = []MailAttachmentMeta{}
			}
			flags := m.flags
			if flags == nil {
				flags = []string{}
			}

			if _, err := q.UpsertMailMessage(ctx, sqlcgen.UpsertMailMessageParams{
				ID:                stableID,
				WorkspaceID:       workspaceID,
				MailAccountID:     accountID,
				FolderID:          folderID,
				Uidvalidity:       m.uidValidity,
				Uid:               m.uid,
				ThreadID:          "",
				MessageIDHeader:   msgIDHeader,
				InReplyTo:         inReplyTo,
				ReferencesJson:    mustMarshalJSON(refs),
				Subject:           subject,
				FromName:          fromName,
				FromAddress:       fromAddr,
				FromJson:          mustMarshalJSON(fromList),
				ToJson:            mustMarshalJSON(toList),
				CcJson:            mustMarshalJSON(ccList),
				BccJson:           mustMarshalJSON(bccList),
				ReplyToJson:       mustMarshalJSON(replyToList),
				SentAt:            m.sentAt,
				ReceivedAt:        m.receivedAt,
				SizeBytes:         m.sizeBytes,
				FlagsJson:         mustMarshalJSON(flags),
				IsRead:            boolToInt64(m.isRead),
				IsFlagged:         boolToInt64(m.isFlagged),
				IsAnswered:        boolToInt64(m.isAnswered),
				IsDraft:           boolToInt64(m.isDraft),
				HasAttachments:    boolToInt64(len(atts) > 0),
				BodyStructureJson: m.bodyStructJSON,
				AttachmentsJson:   mustMarshalJSON(atts),
				Snippet:           m.parsed.Snippet,
				TextBody:          m.parsed.TextBody,
				HasHtml:           boolToInt64(m.parsed.HasHTML),
				RawBlobSha256:     m.blob.SHA256,
				BodyFetched:       1,
				CreatedAt:         nowStr,
				UpdatedAt:         nowStr,
			}); err != nil {
				return err
			}
		}

		if err := q.UpdateMailFolderSyncState(ctx, sqlcgen.UpdateMailFolderSyncStateParams{
			Uidvalidity:   uidValidity,
			HighestModseq: 0,
			LastSyncedUid: highestUID,
			LastSyncedAt:  nowStr,
			UpdatedAt:     nowStr,
			WorkspaceID:   workspaceID,
			ID:            folderID,
		}); err != nil {
			return err
		}
		return q.RefreshMailFolderCounts(ctx, sqlcgen.RefreshMailFolderCountsParams{
			UpdatedAt:   nowStr,
			WorkspaceID: workspaceID,
			ID:          folderID,
		})
	})
}

func (s *Service) runStoreFlagsJob(ctx context.Context, rc jobs.RunContext) error {
	var payload storeFlagsPayload
	if err := json.Unmarshal(rc.Job.Payload, &payload); err != nil || payload.MessageID == "" {
		return jobs.Permanent(errors.New("invalid store_flags job payload"))
	}

	row, err := s.store.Queries().GetMailMessageForFlagSync(ctx, sqlcgen.GetMailMessageForFlagSyncParams{
		WorkspaceID: rc.Job.WorkspaceID,
		ID:          payload.MessageID,
	})
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	if row.UserStatus != "active" || row.CredentialCipher == "" || row.AccountState == "reauthorization_required" {
		return nil
	}

	creds, err := s.AccountCredentials(ctx, row.WorkspaceID, row.UserID, row.MailAccountID)
	if err != nil {
		if errors.Is(err, ErrMailAuthFailed) {
			s.recordAccountSyncFailure(ctx, row.WorkspaceID, row.MailAccountID, "reauthorization_required", "auth_error", ErrMailAuthFailed.Error())
			return jobs.Permanent(ErrMailAuthFailed)
		}
		return err
	}

	cmdCtx, cancel := context.WithTimeout(ctx, defaultIMAPCommandTimeout)
	defer cancel()

	client, conn, err := s.DialIMAP(cmdCtx, IMAPConnectConfig{
		Host:     row.ImapHost,
		Port:     int(row.ImapPort),
		Security: row.ImapSecurity,
		Username: row.ImapUsername,
		Password: creds.IMAPPassword,
	})
	if err != nil {
		return err
	}
	defer func() { _ = client.Close() }()

	if deadline, ok := cmdCtx.Deadline(); ok {
		_ = conn.SetDeadline(deadline)
	}
	stopWatch := cancelConnOnDone(cmdCtx, conn)
	defer stopWatch()

	if err := client.Login(row.ImapUsername, creds.IMAPPassword).Wait(); err != nil {
		var imapErr *imap.Error
		if errors.As(err, &imapErr) && imapErr.Type == imap.StatusResponseTypeNo {
			s.recordAccountSyncFailure(ctx, row.WorkspaceID, row.MailAccountID, "reauthorization_required", "auth_error", ErrMailAuthFailed.Error())
			return jobs.Permanent(ErrMailAuthFailed)
		}
		return classifyDialError(err, row.ImapSecurity == SecurityLocalBridge)
	}

	selectData, err := client.Select(row.FolderImapName, nil).Wait()
	if err != nil {
		return fmt.Errorf("select %s for flag write-back: %w", row.FolderImapName, err)
	}
	if int64(selectData.UIDValidity) != row.Uidvalidity {
		// UIDVALIDITY changed on the server; do not mutate an unrelated UID.
		_ = client.Logout().Wait()
		return nil
	}

	current := row
	for iter := 0; iter < maxFlagSyncIterations; iter++ {
		var uidSet imap.UIDSet
		uidSet.AddNum(imap.UID(current.Uid))
		op := imap.StoreFlagsDel
		if current.IsRead != 0 {
			op = imap.StoreFlagsAdd
		}
		if err := client.Store(uidSet, &imap.StoreFlags{
			Op:     op,
			Silent: true,
			Flags:  []imap.Flag{imap.FlagSeen},
		}, nil).Close(); err != nil {
			return fmt.Errorf("imap store flags uid %d: %w", current.Uid, err)
		}

		// Re-check local state in case the User toggled read/unread again while STORE was in flight.
		fresh, err := s.store.Queries().GetMailMessageForFlagSync(ctx, sqlcgen.GetMailMessageForFlagSyncParams{
			WorkspaceID: rc.Job.WorkspaceID,
			ID:          payload.MessageID,
		})
		if err != nil || fresh.Version == current.Version || fresh.IsRead == current.IsRead {
			break
		}
		current = fresh
	}

	_ = client.Logout().Wait()
	return nil
}

func (s *Service) recordAccountSyncFailure(ctx context.Context, workspaceID, accountID, accountState, sseState, detail string) {
	nowStr := db.FormatTime(s.clock.Now().UTC())
	_ = s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := q.UpdateMailAccountSyncResult(ctx, sqlcgen.UpdateMailAccountSyncResultParams{
			State:        accountState,
			LastError:    detail,
			LastSyncedAt: "",
			UpdatedAt:    nowStr,
			WorkspaceID:  workspaceID,
			ID:           accountID,
		}); err != nil {
			return err
		}
		return q.UpsertMailAccountSyncAttempt(ctx, sqlcgen.UpsertMailAccountSyncAttemptParams{
			MailAccountID: accountID,
			WorkspaceID:   workspaceID,
			LastAttemptAt: nowStr,
			UpdatedAt:     nowStr,
		})
	})
	if s.sse != nil {
		s.sse.PublishSyncStatus(workspaceID, sse.SyncStatusEvent{
			Pillar:       "mail",
			ConnectionID: accountID,
			State:        sseState,
			Detail:       detail,
		})
	}
}

type bodyStructureNode struct {
	Type        string              `json:"type"`
	Subtype     string              `json:"subtype"`
	Params      map[string]string   `json:"params,omitempty"`
	Encoding    string              `json:"encoding,omitempty"`
	Size        uint32              `json:"size,omitempty"`
	Disposition string              `json:"disposition,omitempty"`
	Children    []bodyStructureNode `json:"children,omitempty"`
}

func encodeBodyStructure(bs imap.BodyStructure) string {
	if bs == nil {
		return "{}"
	}
	node := buildBodyStructureNode(bs)
	b, err := json.Marshal(node)
	if err != nil {
		return "{}"
	}
	return string(b)
}

func buildBodyStructureNode(bs imap.BodyStructure) bodyStructureNode {
	switch v := bs.(type) {
	case *imap.BodyStructureSinglePart:
		node := bodyStructureNode{
			Type:     strings.ToLower(v.Type),
			Subtype:  strings.ToLower(v.Subtype),
			Params:   v.Params,
			Encoding: v.Encoding,
			Size:     v.Size,
		}
		if disp := v.Disposition(); disp != nil {
			node.Disposition = strings.ToLower(disp.Value)
		}
		return node
	case *imap.BodyStructureMultiPart:
		children := make([]bodyStructureNode, 0, len(v.Children))
		for _, ch := range v.Children {
			children = append(children, buildBodyStructureNode(ch))
		}
		return bodyStructureNode{
			Type:     "multipart",
			Subtype:  strings.ToLower(v.Subtype),
			Children: children,
		}
	default:
		return bodyStructureNode{}
	}
}

func convertIMAPAddresses(addrs []imap.Address) []MailAddress {
	if len(addrs) == 0 {
		return nil
	}
	out := make([]MailAddress, 0, len(addrs))
	for _, a := range addrs {
		email := a.Addr()
		name := strings.TrimSpace(a.Name)
		if email == "" && name == "" {
			continue
		}
		out = append(out, MailAddress{Name: name, Address: email})
	}
	return out
}

func pickAddresses(primary, fallback []MailAddress) []MailAddress {
	if len(primary) > 0 {
		return primary
	}
	if len(fallback) > 0 {
		return fallback
	}
	return []MailAddress{}
}

func firstNonEmpty(a, b string) string {
	if strings.TrimSpace(a) != "" {
		return a
	}
	return b
}

func mustMarshalJSON(v any) string {
	b, err := json.Marshal(v)
	if err != nil {
		return "[]"
	}
	return string(b)
}
