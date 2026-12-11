package mail

import (
	"context"
	"database/sql"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
)

// MaxRuleRunScanLimit bounds how many current Inbox messages a manual
// "Run now" call inspects in a single request.
const (
	MaxRuleRunScanLimit        = 2000
	ruleRunChunkSize           = 200
	arrivalRulesCleanupTimeout = 5 * time.Second
)

// RunMailRuleResult is returned by POST /api/v1/mail/rules/{id}/run.
type RunMailRuleResult struct {
	MatchedCount int64 `json:"matched_count" doc:"Number of scanned Inbox messages that matched the rule."`
	AppliedCount int64 `json:"applied_count" doc:"Number of matching messages the rule was applied to (0 when dry_run is true)."`
	SkippedCount int64 `json:"skipped_count" doc:"Number of matching messages skipped because they were mid-move or had an unresolvable destination folder."`
	Truncated    bool  `json:"truncated" doc:"True when more than 2,000 Inbox messages exist and only the newest 2,000 were scanned."`
}

// RuleMessageOutcome describes what rule execution did to one message.
// Callers such as incremental sync inspect MarkedRead, Archived, and Trashed
// to suppress new-mail notifications cleanly.
type RuleMessageOutcome struct {
	MessageID      string
	MatchedRuleIDs []string
	Applied        bool
	Skipped        bool
	MarkedRead     bool
	Starred        bool
	Pinned         bool
	Moved          bool
	MovedToFolder  string
	Archived       bool
	Trashed        bool
	MoveSkipped    bool
}

// SuppressNotification reports whether rule execution already handled the
// message in a way that should suppress new-mail notifications (marked read,
// archived, or trashed).
func (o RuleMessageOutcome) SuppressNotification() bool {
	return o.Applied && (o.MarkedRead || o.Archived || o.Trashed)
}

// RuleExecBatchResult summarizes a batch of messages run through Mail Rules.
type RuleExecBatchResult struct {
	Outcomes     []RuleMessageOutcome
	MatchedCount int64
	AppliedCount int64
	SkippedCount int64
	notified     bool
}

type accountRoleKey struct {
	accountID string
	role      string
}

type ruleFolderIndex struct {
	byID          map[string]sqlcgen.MailFolder
	byAccountRole map[accountRoleKey]sqlcgen.MailFolder
}

func buildRuleFolderIndexTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string) (ruleFolderIndex, error) {
	rows, err := q.ListMailFolders(ctx, sqlcgen.ListMailFoldersParams{
		WorkspaceID: workspaceID,
		AccountID:   "",
	})
	if err != nil {
		return ruleFolderIndex{}, err
	}
	idx := ruleFolderIndex{
		byID:          make(map[string]sqlcgen.MailFolder, len(rows)),
		byAccountRole: make(map[accountRoleKey]sqlcgen.MailFolder),
	}
	for _, f := range rows {
		idx.byID[f.ID] = f
		if f.Selectable && f.Role != "" {
			key := accountRoleKey{accountID: f.MailAccountID, role: f.Role}
			if _, exists := idx.byAccountRole[key]; !exists {
				idx.byAccountRole[key] = f
			}
		}
	}
	return idx, nil
}

func (idx ruleFolderIndex) resolveMoveTarget(action MailRuleAction, accountID string) (sqlcgen.MailFolder, bool) {
	switch action.Type {
	case RuleActionMoveToFolder:
		f, ok := idx.byID[action.FolderID]
		if !ok || !f.Selectable || f.MailAccountID != accountID || isForbiddenRuleTargetRole(f.Role) {
			return sqlcgen.MailFolder{}, false
		}
		return f, true
	case RuleActionArchive:
		f, ok := idx.byAccountRole[accountRoleKey{accountID: accountID, role: RoleArchive}]
		return f, ok
	case RuleActionTrash:
		f, ok := idx.byAccountRole[accountRoleKey{accountID: accountID, role: RoleTrash}]
		return f, ok
	default:
		return sqlcgen.MailFolder{}, false
	}
}

func ruleEvalMessageFromRow(m sqlcgen.MailMessage) RuleEvalMessage {
	return RuleEvalMessage{
		FromName:        m.FromName,
		FromAddress:     m.FromAddress,
		From:            decodeAddressSlice(m.FromJson),
		To:              decodeAddressSlice(m.ToJson),
		Cc:              decodeAddressSlice(m.CcJson),
		Subject:         m.Subject,
		TextBody:        m.TextBody,
		BodyUnavailable: m.BodyFetched == 0 && m.TextBody == "",
		HasAttachments:  m.HasAttachments != 0,
		ListID:          m.ListID,
		ListUnsubscribe: m.ListUnsubscribe,
	}
}

type ruleMessagePlan struct {
	MatchedRuleIDs   []string
	EffectiveRuleIDs []string
	MarkRead         bool
	Star             bool
	Pin              bool
	MoveAction       string
	MoveDest         *sqlcgen.MailFolder
	MoveSkipped      bool
}

func (p ruleMessagePlan) matched() bool {
	return len(p.MatchedRuleIDs) > 0
}

func (p ruleMessagePlan) hasAnyExecutableAction() bool {
	return p.MarkRead || p.Star || p.Pin || p.MoveDest != nil
}

// planRuleActionsForMessage evaluates rules in slice order (assumed sorted by
// position) against msg and aggregates non-conflicting flag actions plus the
// first resolvable folder-moving action. Evaluation stops early when a
// matching rule sets stop_processing or moves msg out of its current folder,
// dropping any earlier pin per ADR-0015.
func planRuleActionsForMessage(rules []MailRuleResource, msg sqlcgen.MailMessage, folders ruleFolderIndex, includeDisabled bool) ruleMessagePlan {
	var plan ruleMessagePlan
	evalMsg := ruleEvalMessageFromRow(msg)

	for _, rule := range rules {
		if !includeDisabled && !rule.Enabled {
			continue
		}
		if !MatchesRuleAccount(rule.MailAccountID, msg.MailAccountID) {
			continue
		}
		if !MatchRuleConditions(rule.MatchMode, rule.Conditions, evalMsg) {
			continue
		}

		plan.MatchedRuleIDs = append(plan.MatchedRuleIDs, rule.ID)

		ruleHasAction := false
		movedOutOfInbox := false
		for _, act := range rule.Actions {
			switch act.Type {
			case RuleActionMarkRead:
				plan.MarkRead = true
				ruleHasAction = true
			case RuleActionStar:
				plan.Star = true
				ruleHasAction = true
			case RuleActionPin:
				plan.Pin = true
				ruleHasAction = true
			case RuleActionMoveToFolder, RuleActionArchive, RuleActionTrash:
				if plan.MoveDest != nil {
					continue
				}
				dest, ok := folders.resolveMoveTarget(act, msg.MailAccountID)
				if !ok {
					plan.MoveSkipped = true
					continue
				}
				if dest.ID == msg.FolderID {
					// Already in the destination folder (e.g. move_to_folder targeting
					// Inbox): treat as a no-op so it never blocks a later rule's move.
					continue
				}
				destCopy := dest
				plan.MoveDest = &destCopy
				plan.MoveAction = act.Type
				ruleHasAction = true
				movedOutOfInbox = true
			}
		}

		if plan.MoveDest != nil && plan.MoveDest.ID != msg.FolderID {
			// Leaving Inbox always unpins (ADR-0015).
			plan.Pin = false
		}
		if ruleHasAction {
			plan.EffectiveRuleIDs = append(plan.EffectiveRuleIDs, rule.ID)
		}
		if rule.StopProcessing || movedOutOfInbox {
			break
		}
	}

	return plan
}

// executePlannedRulesTx evaluates rules against messages inside run's open
// write transaction, applies actions per message with skip-and-report
// semantics, and records match_count / last_matched_at for matched rules.
func executePlannedRulesTx(
	ctx context.Context,
	run *triageRun,
	rules []MailRuleResource,
	messages []sqlcgen.MailMessage,
	folders ruleFolderIndex,
	includeDisabled bool,
) (RuleExecBatchResult, error) {
	var out RuleExecBatchResult
	if len(rules) == 0 || len(messages) == 0 {
		return out, nil
	}

	type pendingEntry struct {
		outcomeIdx int
		plan       ruleMessagePlan
	}

	out.Outcomes = make([]RuleMessageOutcome, len(messages))
	specs := make([]ruleMessageActionSpec, 0, len(messages))
	entries := make([]pendingEntry, 0, len(messages))

	for i, m := range messages {
		plan := planRuleActionsForMessage(rules, m, folders, includeDisabled)
		outcome := RuleMessageOutcome{
			MessageID:      m.ID,
			MatchedRuleIDs: plan.MatchedRuleIDs,
			MoveSkipped:    plan.MoveSkipped,
		}
		if !plan.matched() {
			out.Outcomes[i] = outcome
			continue
		}

		out.MatchedCount++

		if m.Uidvalidity == 0 || !plan.hasAnyExecutableAction() {
			outcome.Skipped = true
			out.SkippedCount++
			out.Outcomes[i] = outcome
			continue
		}

		out.Outcomes[i] = outcome
		specs = append(specs, ruleMessageActionSpec{
			Message:  m,
			MarkRead: plan.MarkRead,
			Star:     plan.Star,
			Pin:      plan.Pin,
			MoveDest: plan.MoveDest,
		})
		entries = append(entries, pendingEntry{outcomeIdx: i, plan: plan})
	}

	applyResults, err := run.applyRuleActions(ctx, specs)
	if err != nil {
		return RuleExecBatchResult{}, err
	}

	ruleMatchCounts := make(map[string]int64)
	var ruleOrder []string
	for j, res := range applyResults {
		entry := entries[j]
		o := &out.Outcomes[entry.outcomeIdx]
		if res.Skipped || !res.Applied {
			o.Skipped = true
			out.SkippedCount++
			continue
		}

		o.Applied = true
		o.MarkedRead = entry.plan.MarkRead
		o.Starred = entry.plan.Star
		o.Pinned = entry.plan.Pin && !res.Moved
		o.Moved = res.Moved
		if res.Moved && entry.plan.MoveDest != nil {
			o.MovedToFolder = entry.plan.MoveDest.ID
			o.Archived = entry.plan.MoveAction == RuleActionArchive || entry.plan.MoveDest.Role == RoleArchive
			o.Trashed = entry.plan.MoveAction == RuleActionTrash || entry.plan.MoveDest.Role == RoleTrash
		}
		out.AppliedCount++

		for _, ruleID := range entry.plan.EffectiveRuleIDs {
			if _, seen := ruleMatchCounts[ruleID]; !seen {
				ruleOrder = append(ruleOrder, ruleID)
			}
			ruleMatchCounts[ruleID]++
		}
	}

	for _, ruleID := range ruleOrder {
		if err := run.q.RecordMailRuleMatches(ctx, sqlcgen.RecordMailRuleMatchesParams{
			MatchDelta:    ruleMatchCounts[ruleID],
			LastMatchedAt: sql.NullString{String: run.nowStr, Valid: true},
			WorkspaceID:   run.ws,
			ID:            ruleID,
		}); err != nil {
			return RuleExecBatchResult{}, err
		}
	}

	return out, nil
}

// ExecuteRulesOnMessages evaluates all enabled Mail Rules in workspaceID
// against the named Inbox messages in position order, applying actions per
// message without aborting the batch on mid-move messages or deleted folders.
// Large batches are processed in bounded write transactions (ruleRunChunkSize
// per commit). Designed for incremental sync arrivals as well as direct
// service callers.
func (s *Service) ExecuteRulesOnMessages(ctx context.Context, workspaceID string, messageIDs []string) (RuleExecBatchResult, error) {
	if len(messageIDs) == 0 {
		return RuleExecBatchResult{}, nil
	}
	deduped := make([]string, 0, len(messageIDs))
	seen := make(map[string]struct{}, len(messageIDs))
	for _, mid := range messageIDs {
		if mid == "" {
			continue
		}
		if _, dup := seen[mid]; dup {
			continue
		}
		seen[mid] = struct{}{}
		deduped = append(deduped, mid)
	}
	if len(deduped) == 0 {
		return RuleExecBatchResult{}, nil
	}

	var total RuleExecBatchResult
	for start := 0; start < len(deduped); start += ruleRunChunkSize {
		end := min(start+ruleRunChunkSize, len(deduped))
		chunkIDs := deduped[start:end]

		var (
			chunkRes RuleExecBatchResult
			run      *triageRun
			noRules  bool
		)
		err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			ruleRows, err := q.ListEnabledMailRules(ctx, workspaceID)
			if err != nil {
				return err
			}
			if len(ruleRows) == 0 {
				noRules = true
				return nil
			}
			folders, err := buildRuleFolderIndexTx(ctx, q, workspaceID)
			if err != nil {
				return err
			}
			rules := make([]MailRuleResource, len(ruleRows))
			for i, row := range ruleRows {
				rules[i] = ruleFromRow(row, folders.byID)
			}
			triageRows, err := q.ListMailTriageMessagesByIDs(ctx, sqlcgen.ListMailTriageMessagesByIDsParams{
				WorkspaceID: workspaceID,
				Ids:         chunkIDs,
			})
			if err != nil {
				return err
			}
			byID := make(map[string]sqlcgen.ListMailTriageMessagesByIDsRow, len(triageRows))
			for _, row := range triageRows {
				byID[row.MailMessage.ID] = row
			}
			inboxMsgs := make([]sqlcgen.MailMessage, 0, len(chunkIDs))
			for _, mid := range chunkIDs {
				row, ok := byID[mid]
				if !ok || row.FolderRole != RoleInbox || row.MailMessage.IsDraft != 0 {
					continue
				}
				inboxMsgs = append(inboxMsgs, row.MailMessage)
			}
			if len(inboxMsgs) == 0 {
				return nil
			}
			run = s.newTriageRun(q, workspaceID)
			chunkRes, err = executePlannedRulesTx(ctx, run, rules, inboxMsgs, folders, false)
			if err != nil {
				return err
			}
			return run.refreshCounts(ctx)
		})
		if err != nil {
			return total, err
		}
		if noRules {
			return total, nil
		}
		total.Outcomes = append(total.Outcomes, chunkRes.Outcomes...)
		total.MatchedCount += chunkRes.MatchedCount
		total.AppliedCount += chunkRes.AppliedCount
		total.SkippedCount += chunkRes.SkippedCount
		if run != nil {
			run.publishCounts(ctx)
			if run.last.Seq != 0 && s.syncSvc != nil {
				s.syncSvc.NotifyChange(run.last)
				total.notified = true
			}
		}
	}
	return total, nil
}

// enabledRuleProfileForAccount inspects enabled Mail Rules applicable to
// accountID in one query, reporting whether any enabled rule applies and
// whether any matching rule inspects message body text. Errors are logged and
// treated as (false, false) so incremental sync never aborts.
func (s *Service) enabledRuleProfileForAccount(ctx context.Context, workspaceID, accountID string) (hasRules, hasBodyRules bool) {
	rows, err := s.store.Queries().ListEnabledMailRules(ctx, workspaceID)
	if err != nil {
		s.logger.Warn("mail: check enabled rules before incremental fetch failed",
			"workspace_id", workspaceID, "account_id", accountID, "error", err)
		return false, false
	}
	for _, row := range rows {
		if !MatchesRuleAccount(row.MailAccountID, accountID) {
			continue
		}
		hasRules = true
		for _, cond := range decodeRuleConditions(row.ConditionsJson) {
			if cond.Field == RuleFieldBody {
				hasBodyRules = true
				return true, true
			}
		}
	}
	return hasRules, false
}

type arrivalRuleResult struct {
	suppressed  map[string]bool
	movedFolder map[string]string
	notified    bool
}

// executeRulesOnArrivals runs enabled Mail Rules against newly arrived
// rulesEligible Inbox messages during incremental IMAP or POP3 sync. Rule
// execution errors are logged cleanly and never fail or abort the sync itself.
// When ctx is already cancelled (e.g., job cancellation after batch commit),
// rules still execute under a short bounded non-cancelled context so already
// committed arrivals are not left unprocessed.
func (s *Service) executeRulesOnArrivals(ctx context.Context, workspaceID string, messageIDs []string) arrivalRuleResult {
	if len(messageIDs) == 0 {
		return arrivalRuleResult{}
	}
	if s.beforeExecArrivalRules != nil {
		if err := s.beforeExecArrivalRules(workspaceID, messageIDs); err != nil {
			s.logger.Warn("mail: automatic rule execution on new arrivals failed",
				"workspace_id", workspaceID, "count", len(messageIDs), "error", err)
			return arrivalRuleResult{}
		}
	}
	ruleCtx := ctx
	if ctx.Err() != nil {
		var cancel context.CancelFunc
		ruleCtx, cancel = context.WithTimeout(context.WithoutCancel(ctx), arrivalRulesCleanupTimeout)
		defer cancel()
	}
	res, err := s.ExecuteRulesOnMessages(ruleCtx, workspaceID, messageIDs)
	if err != nil {
		s.logger.Warn("mail: automatic rule execution on new arrivals failed",
			"workspace_id", workspaceID, "count", len(messageIDs), "error", err)
	}
	out := arrivalRuleResult{notified: res.notified}
	for _, o := range res.Outcomes {
		if o.SuppressNotification() {
			if out.suppressed == nil {
				out.suppressed = make(map[string]bool)
			}
			out.suppressed[o.MessageID] = true
		}
		if o.Applied && o.Moved && o.MovedToFolder != "" {
			if out.movedFolder == nil {
				out.movedFolder = make(map[string]string)
			}
			out.movedFolder[o.MessageID] = o.MovedToFolder
		}
	}
	return out
}

// RunRule scans up to MaxRuleRunScanLimit current RoleInbox messages for the
// rule's target account(s). When dryRun is true it counts matches without
// mutating messages or rule statistics; when dryRun is false it applies the
// rule per message in bounded write transactions (ruleRunChunkSize per commit)
// with skip-and-report semantics and emits SSE updates.
func (s *Service) RunRule(ctx context.Context, workspaceID, userID, ruleID string, dryRun bool) (RunMailRuleResult, error) {
	var (
		out        RunMailRuleResult
		matchedIDs []string
	)
	err := s.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := ensureActiveWorkspaceTx(ctx, q, userID, workspaceID); err != nil {
			return err
		}
		row, err := requireRuleTx(ctx, q, workspaceID, ruleID)
		if err != nil {
			return err
		}
		rule := ruleFromRow(row, nil)
		msgs, err := q.ListMailInboxMessagesForRuleRun(ctx, sqlcgen.ListMailInboxMessagesForRuleRunParams{
			WorkspaceID:   workspaceID,
			MailAccountID: rule.MailAccountID,
			ScanLimit:     MaxRuleRunScanLimit + 1,
		})
		if err != nil {
			return err
		}
		if len(msgs) > MaxRuleRunScanLimit {
			out.Truncated = true
			msgs = msgs[:MaxRuleRunScanLimit]
		}
		for _, m := range msgs {
			if MatchesRuleAccount(rule.MailAccountID, m.MailAccountID) &&
				MatchRuleConditions(rule.MatchMode, rule.Conditions, ruleEvalMessageFromRow(m)) {
				out.MatchedCount++
				if !dryRun {
					matchedIDs = append(matchedIDs, m.ID)
				}
			}
		}
		return nil
	})
	if err != nil || dryRun || len(matchedIDs) == 0 {
		return out, err
	}

	// Reset MatchedCount and accumulate exact live counts across chunks so
	// messages that concurrently moved out of Inbox between scan and chunk
	// execution are accounted for cleanly without holding SQLite's write lock
	// for the whole 2,000-message batch.
	out.MatchedCount = 0
	for start := 0; start < len(matchedIDs); start += ruleRunChunkSize {
		end := min(start+ruleRunChunkSize, len(matchedIDs))
		chunkIDs := matchedIDs[start:end]

		var (
			chunkBatch RuleExecBatchResult
			run        *triageRun
		)
		err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			if err := ensureActiveWorkspaceTx(ctx, q, userID, workspaceID); err != nil {
				return err
			}
			row, err := requireRuleTx(ctx, q, workspaceID, ruleID)
			if err != nil {
				return err
			}
			folders, err := buildRuleFolderIndexTx(ctx, q, workspaceID)
			if err != nil {
				return err
			}
			rule := ruleFromRow(row, folders.byID)
			triageRows, err := q.ListMailTriageMessagesByIDs(ctx, sqlcgen.ListMailTriageMessagesByIDsParams{
				WorkspaceID: workspaceID,
				Ids:         chunkIDs,
			})
			if err != nil {
				return err
			}
			byID := make(map[string]sqlcgen.ListMailTriageMessagesByIDsRow, len(triageRows))
			for _, tr := range triageRows {
				byID[tr.MailMessage.ID] = tr
			}
			chunkMsgs := make([]sqlcgen.MailMessage, 0, len(chunkIDs))
			for _, mid := range chunkIDs {
				tr, ok := byID[mid]
				if !ok || tr.FolderRole != RoleInbox || tr.MailMessage.IsDraft != 0 {
					continue
				}
				chunkMsgs = append(chunkMsgs, tr.MailMessage)
			}
			if len(chunkMsgs) == 0 {
				return nil
			}
			run = s.newTriageRun(q, workspaceID)
			chunkBatch, err = executePlannedRulesTx(ctx, run, []MailRuleResource{rule}, chunkMsgs, folders, true)
			if err != nil {
				return err
			}
			return run.refreshCounts(ctx)
		})
		if err != nil {
			return out, err
		}
		out.MatchedCount += chunkBatch.MatchedCount
		out.AppliedCount += chunkBatch.AppliedCount
		out.SkippedCount += chunkBatch.SkippedCount
		if run != nil {
			run.publishCounts(ctx)
			if run.last.Seq != 0 && s.syncSvc != nil {
				s.syncSvc.NotifyChange(run.last)
			}
		}
	}
	return out, nil
}
