package tasks

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"net/url"
	"path"
	"strings"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
)

const (
	ItemLinkStatusLive    = "live"
	ItemLinkStatusTrashed = "trashed"
	ItemLinkStatusDeleted = "deleted"

	itemLinkScheme = "outpost-item://"
)

// ResolveItemLinkParams identifies an Outpost Item Link (`outpost-item://...`)
// to resolve against live Workspace records.
type ResolveItemLinkParams struct {
	Kind         string
	TargetID     string
	FallbackKey  string
	RecurrenceID string
	Date         string
}

// ItemLinkResolution is the JSON response of POST /api/v1/notes/resolve-item-link,
// carrying live/trashed/deleted state, a durable canonical `outpost-item://` URI,
// and Pillar-specific route metadata for click-through navigation.
type ItemLinkResolution struct {
	Status       string `json:"status" enum:"live,trashed,deleted" doc:"Resolution status of the linked item (live, trashed, or deleted)."`
	Kind         string `json:"kind" enum:"contact,email,task,event,file,note" doc:"Target Pillar kind."`
	TargetID     string `json:"target_id" doc:"Resolved target resource ID (or requested target_id when deleted)."`
	Title        string `json:"title" doc:"Current display title of the resolved item, or empty when deleted."`
	CanonicalURI string `json:"canonical_uri" doc:"Durable outpost-item:// URI carrying healing metadata when available."`

	// Drive and Notes route metadata (file and note kinds).
	ParentID     string `json:"parent_id,omitempty" doc:"Parent Drive folder ID (empty for Workspace root)."`
	Hidden       bool   `json:"hidden,omitempty" doc:"True when the Drive item is hidden (dotfile or external tool directory)."`
	IsFolder     bool   `json:"is_folder,omitempty" doc:"True when the Drive item is a folder."`
	InNoteFolder bool   `json:"in_note_folder,omitempty" doc:"True when the Drive item is an eligible Note inside the Workspace Notes tree."`
	RelPath      string `json:"rel_path,omitempty" doc:"Resolved Workspace-relative Drive path when live."`

	// Mail route metadata (email kind).
	ThreadID  string `json:"thread_id,omitempty" doc:"Resolved Mail conversation/thread ID."`
	IsDraft   bool   `json:"is_draft,omitempty" doc:"True when the resolved email is a local draft or resides in a Drafts folder."`
	MessageID string `json:"message_id,omitempty" doc:"Normalized RFC Message-ID header without angle brackets."`
	AccountID string `json:"account_id,omitempty" doc:"Resolved Mail Account ID."`
	FolderID  string `json:"folder_id,omitempty" doc:"Resolved Mail Folder ID."`

	// Calendar route metadata (event kind).
	CalendarID   string `json:"calendar_id,omitempty" doc:"Resolved Calendar ID."`
	UID          string `json:"uid,omitempty" doc:"iCalendar UID of the event."`
	Date         string `json:"date,omitempty" doc:"Event or occurrence start civil date (YYYY-MM-DD)."`
	RecurrenceID string `json:"recurrence_id,omitempty" doc:"Occurrence RECURRENCE-ID when targeting a recurring instance."`

	// Tasks route metadata (task kind).
	Ref       string `json:"ref,omitempty" doc:"Formatted T- reference when kind is task."`
	ParentRef string `json:"parent_ref,omitempty" doc:"Formatted T- reference of the parent Task when target is a Subtask."`
	Archived  bool   `json:"archived,omitempty" doc:"True when the resolved Task is archived."`
}

// ResolveItemLink resolves a cross-Pillar `outpost-item://` link strictly inside
// workspaceID, reusing Tasks' Email Message-ID and Calendar UID healing logic.
// Missing or cross-Workspace targets return Status=deleted with no leaked metadata.
func ResolveItemLink(
	ctx context.Context,
	store *db.Store,
	workspaceID string,
	params ResolveItemLinkParams,
) (ItemLinkResolution, error) {
	if store == nil {
		return ItemLinkResolution{}, fmt.Errorf("tasks: store is unavailable")
	}
	kind, err := validateLinkKind(params.Kind)
	if err != nil {
		return ItemLinkResolution{}, err
	}
	targetID := strings.TrimSpace(params.TargetID)
	if targetID == "" {
		return ItemLinkResolution{}, fmt.Errorf("%w: target_id is required", ErrValidation)
	}
	fallbackKey := strings.TrimSpace(params.FallbackKey)
	recurrenceID := strings.TrimSpace(params.RecurrenceID)
	reqDate := validateCivilDate(strings.TrimSpace(params.Date))

	var out ItemLinkResolution
	err = store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var rErr error
		switch kind {
		case LinkKindEmail:
			out, rErr = resolveItemLinkEmailTx(ctx, q, workspaceID, targetID, fallbackKey)
		case LinkKindEvent:
			out, rErr = resolveItemLinkEventTx(ctx, q, workspaceID, targetID, fallbackKey, recurrenceID, reqDate)
		case LinkKindFile, LinkKindNote:
			out, rErr = resolveItemLinkDriveTx(ctx, q, workspaceID, kind, targetID)
		case LinkKindContact:
			out, rErr = resolveItemLinkContactTx(ctx, q, workspaceID, targetID)
		case LinkKindTask:
			out, rErr = resolveItemLinkTaskTx(ctx, q, workspaceID, targetID)
		default:
			return fmt.Errorf("%w: unsupported link kind %q", ErrValidation, kind)
		}
		return rErr
	})
	return out, err
}

func validateCivilDate(raw string) string {
	if len(raw) != 10 {
		return ""
	}
	parsed, err := time.Parse("2006-01-02", raw)
	if err != nil || parsed.Format("2006-01-02") != raw {
		return ""
	}
	return raw
}

func formatItemLinkCanonicalURI(kind, targetID, fallbackKey, recurrenceID, date string) string {
	base := itemLinkScheme + kind + "/" + url.PathEscape(targetID)
	var parts []string
	switch kind {
	case LinkKindEmail:
		if mid := normalizeMessageID(fallbackKey); mid != "" {
			parts = append(parts, "mid="+url.QueryEscape(mid))
		}
	case LinkKindEvent:
		if uid := strings.TrimSpace(fallbackKey); uid != "" {
			parts = append(parts, "uid="+url.QueryEscape(uid))
		}
		if occ := strings.TrimSpace(recurrenceID); occ != "" {
			parts = append(parts, "occ="+url.QueryEscape(occ))
		}
		if d := validateCivilDate(strings.TrimSpace(date)); d != "" {
			parts = append(parts, "date="+url.QueryEscape(d))
		}
	}
	if len(parts) == 0 {
		return base
	}
	return base + "?" + strings.Join(parts, "&")
}

func resolveItemLinkEmailTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	workspaceID, targetID, fallbackKey string,
) (ItemLinkResolution, error) {
	if strings.HasPrefix(targetID, "drf_") {
		draft, err := q.GetItemLinkMailDraftByID(ctx, sqlcgen.GetItemLinkMailDraftByIDParams{
			WorkspaceID: workspaceID,
			ID:          targetID,
		})
		if err == nil {
			return ItemLinkResolution{
				Status:       ItemLinkStatusLive,
				Kind:         LinkKindEmail,
				TargetID:     draft.ID,
				Title:        strings.TrimSpace(draft.Subject),
				CanonicalURI: formatItemLinkCanonicalURI(LinkKindEmail, draft.ID, "", "", ""),
				IsDraft:      true,
				AccountID:    draft.MailAccountID,
			}, nil
		}
		if !errors.Is(err, sql.ErrNoRows) {
			return ItemLinkResolution{}, err
		}
		// Draft was sent or deleted: fall through to Message-ID healing if fallbackKey was supplied.
	} else {
		msg, err := q.GetTaskLinkMailMessageByID(ctx, sqlcgen.GetTaskLinkMailMessageByIDParams{
			WorkspaceID: workspaceID,
			ID:          targetID,
		})
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return ItemLinkResolution{}, err
		}
		if err == nil && msg.FolderRole != "trash" {
			return itemLinkFromMailMessage(
				msg.ID, msg.MailAccountID, msg.FolderID, msg.ThreadID,
				msg.MessageIDHeader, msg.Subject, msg.FolderRole,
				ItemLinkStatusLive, fallbackKey,
			), nil
		}

		storedFoundInTrash := err == nil
		msgID := normalizeMessageID(fallbackKey)
		if storedFoundInTrash && msgID == "" {
			msgID = normalizeMessageID(msg.MessageIDHeader)
		}
		if msgID != "" {
			candidates, fErr := q.FindTaskLinkMailMessagesByMessageID(ctx, sqlcgen.FindTaskLinkMailMessagesByMessageIDParams{
				WorkspaceID:     workspaceID,
				MessageIDHeader: msgID,
			})
			if fErr != nil {
				return ItemLinkResolution{}, fErr
			}
			if len(candidates) > 0 {
				best := pickBestMailCopy(candidates, "")
				status := ItemLinkStatusLive
				if best.FolderRole == "trash" {
					status = ItemLinkStatusTrashed
					if storedFoundInTrash {
						return itemLinkFromMailMessage(
							msg.ID, msg.MailAccountID, msg.FolderID, msg.ThreadID,
							msg.MessageIDHeader, msg.Subject, msg.FolderRole,
							ItemLinkStatusTrashed, msgID,
						), nil
					}
				}
				return itemLinkFromMailMessage(
					best.ID, best.MailAccountID, best.FolderID, best.ThreadID,
					best.MessageIDHeader, best.Subject, best.FolderRole,
					status, msgID,
				), nil
			}
		}

		if storedFoundInTrash {
			return itemLinkFromMailMessage(
				msg.ID, msg.MailAccountID, msg.FolderID, msg.ThreadID,
				msg.MessageIDHeader, msg.Subject, msg.FolderRole,
				ItemLinkStatusTrashed, fallbackKey,
			), nil
		}

		return ItemLinkResolution{
			Status:       ItemLinkStatusDeleted,
			Kind:         LinkKindEmail,
			TargetID:     targetID,
			Title:        "",
			CanonicalURI: formatItemLinkCanonicalURI(LinkKindEmail, targetID, fallbackKey, "", ""),
		}, nil
	}

	if msgID := normalizeMessageID(fallbackKey); msgID != "" {
		candidates, fErr := q.FindTaskLinkMailMessagesByMessageID(ctx, sqlcgen.FindTaskLinkMailMessagesByMessageIDParams{
			WorkspaceID:     workspaceID,
			MessageIDHeader: msgID,
		})
		if fErr != nil {
			return ItemLinkResolution{}, fErr
		}
		if len(candidates) > 0 {
			best := pickBestMailCopy(candidates, "")
			status := ItemLinkStatusLive
			if best.FolderRole == "trash" {
				status = ItemLinkStatusTrashed
			}
			return itemLinkFromMailMessage(
				best.ID, best.MailAccountID, best.FolderID, best.ThreadID,
				best.MessageIDHeader, best.Subject, best.FolderRole,
				status, msgID,
			), nil
		}
	}

	return ItemLinkResolution{
		Status:       ItemLinkStatusDeleted,
		Kind:         LinkKindEmail,
		TargetID:     targetID,
		Title:        "",
		CanonicalURI: formatItemLinkCanonicalURI(LinkKindEmail, targetID, fallbackKey, "", ""),
	}, nil
}

func itemLinkFromMailMessage(
	id, accountID, folderID, threadID, msgIDHeader, subject, folderRole, status, fallbackMsgID string,
) ItemLinkResolution {
	normMsgID := firstNonEmpty(normalizeMessageID(msgIDHeader), normalizeMessageID(fallbackMsgID))
	return ItemLinkResolution{
		Status:       status,
		Kind:         LinkKindEmail,
		TargetID:     id,
		Title:        strings.TrimSpace(subject),
		CanonicalURI: formatItemLinkCanonicalURI(LinkKindEmail, id, normMsgID, "", ""),
		ThreadID:     threadID,
		IsDraft:      folderRole == "drafts",
		MessageID:    normMsgID,
		AccountID:    accountID,
		FolderID:     folderID,
	}
}

func resolveItemLinkEventTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	workspaceID, targetID, fallbackKey, recurrenceID, reqDate string,
) (ItemLinkResolution, error) {
	evt, err := q.GetTaskLinkCalendarEventByID(ctx, sqlcgen.GetTaskLinkCalendarEventByIDParams{
		WorkspaceID: workspaceID,
		ID:          targetID,
	})
	if err == nil {
		return itemLinkFromCalendarEvent(
			evt.ID, evt.CalendarID, evt.Uid, evt.Summary, evt.StartsAt, evt.Recurring,
			fallbackKey, recurrenceID, reqDate,
		), nil
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return ItemLinkResolution{}, err
	}

	if uid := strings.TrimSpace(fallbackKey); uid != "" {
		candidates, fErr := q.FindTaskLinkCalendarEventsByUID(ctx, sqlcgen.FindTaskLinkCalendarEventsByUIDParams{
			WorkspaceID: workspaceID,
			Uid:         uid,
		})
		if fErr != nil {
			return ItemLinkResolution{}, fErr
		}
		if len(candidates) > 0 {
			best := candidates[0]
			return itemLinkFromCalendarEvent(
				best.ID, best.CalendarID, best.Uid, best.Summary, best.StartsAt, best.Recurring,
				uid, recurrenceID, reqDate,
			), nil
		}
	}

	return ItemLinkResolution{
		Status:       ItemLinkStatusDeleted,
		Kind:         LinkKindEvent,
		TargetID:     targetID,
		Title:        "",
		CanonicalURI: formatItemLinkCanonicalURI(LinkKindEvent, targetID, fallbackKey, recurrenceID, reqDate),
	}, nil
}

func itemLinkFromCalendarEvent(
	id, calendarID, eventUID, summary, startsAt string,
	recurring bool,
	fallbackUID, recurrenceID, reqDate string,
) ItemLinkResolution {
	uid := firstNonEmpty(eventUID, fallbackUID)
	effectiveRecID := ""
	if recurring && recurrenceID != "" {
		effectiveRecID = recurrenceID
	}
	var effectiveDate string
	var canonicalDate string
	if effectiveRecID != "" {
		effectiveDate = reqDate
		if effectiveDate == "" && len(effectiveRecID) >= 10 {
			effectiveDate = validateCivilDate(effectiveRecID[:10])
		}
		if effectiveDate == "" && len(startsAt) >= 10 {
			effectiveDate = validateCivilDate(startsAt[:10])
		}
		canonicalDate = effectiveDate
	} else if len(startsAt) >= 10 {
		// Non-recurring events (and series-level links without an occurrence) always
		// resolve to the event's current start day and omit date= from canonical_uri
		// so rescheduling the event never strands stored links on an old date.
		effectiveDate = validateCivilDate(startsAt[:10])
	}
	return ItemLinkResolution{
		Status:       ItemLinkStatusLive,
		Kind:         LinkKindEvent,
		TargetID:     id,
		Title:        strings.TrimSpace(summary),
		CanonicalURI: formatItemLinkCanonicalURI(LinkKindEvent, id, uid, effectiveRecID, canonicalDate),
		CalendarID:   calendarID,
		UID:          uid,
		Date:         effectiveDate,
		RecurrenceID: effectiveRecID,
	}
}

func resolveItemLinkDriveTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	workspaceID, kind, targetID string,
) (ItemLinkResolution, error) {
	item, err := q.GetTaskLinkDriveItemByID(ctx, sqlcgen.GetTaskLinkDriveItemByIDParams{
		WorkspaceID: workspaceID,
		ID:          targetID,
	})
	if errors.Is(err, sql.ErrNoRows) || (err == nil && (item.MissingSince > 0 || item.RelPath == ".trash")) {
		return ItemLinkResolution{
			Status:       ItemLinkStatusDeleted,
			Kind:         kind,
			TargetID:     targetID,
			Title:        "",
			CanonicalURI: formatItemLinkCanonicalURI(kind, targetID, "", "", ""),
		}, nil
	}
	if err != nil {
		return ItemLinkResolution{}, err
	}

	isFolder := item.Kind == "folder"
	inNoteFolder := item.IsEligibleNote != 0

	if isDriveItemTrashed(item.RelPath, item.InDriveTrash) {
		var title string
		if kind == LinkKindNote {
			orig := ""
			if item.TrashOriginalPath != "" {
				orig = stripMarkdownExt(path.Base(item.TrashOriginalPath))
			}
			title = firstNonEmpty(orig, stripMarkdownExt(item.Name), item.Name)
		} else {
			orig := ""
			if item.TrashOriginalPath != "" {
				orig = path.Base(item.TrashOriginalPath)
			}
			title = firstNonEmpty(orig, item.Name)
		}
		return ItemLinkResolution{
			Status:       ItemLinkStatusTrashed,
			Kind:         kind,
			TargetID:     item.ID,
			Title:        title,
			CanonicalURI: formatItemLinkCanonicalURI(kind, item.ID, "", "", ""),
			IsFolder:     isFolder,
			InNoteFolder: inNoteFolder || kind == LinkKindNote,
		}, nil
	}

	hidden := item.Classification != "visible"
	var title string
	if inNoteFolder || kind == LinkKindNote {
		title = firstNonEmpty(item.NoteTitle, stripMarkdownExt(item.Name), item.Name)
	} else {
		title = item.Name
	}

	return ItemLinkResolution{
		Status:       ItemLinkStatusLive,
		Kind:         kind,
		TargetID:     item.ID,
		Title:        title,
		CanonicalURI: formatItemLinkCanonicalURI(kind, item.ID, "", "", ""),
		ParentID:     item.ParentID,
		Hidden:       hidden,
		IsFolder:     isFolder,
		InNoteFolder: inNoteFolder,
		RelPath:      item.RelPath,
	}, nil
}

func resolveItemLinkContactTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	workspaceID, targetID string,
) (ItemLinkResolution, error) {
	contact, err := q.GetTaskLinkContactByID(ctx, sqlcgen.GetTaskLinkContactByIDParams{
		WorkspaceID: workspaceID,
		ID:          targetID,
	})
	if errors.Is(err, sql.ErrNoRows) {
		return ItemLinkResolution{
			Status:       ItemLinkStatusDeleted,
			Kind:         LinkKindContact,
			TargetID:     targetID,
			Title:        "",
			CanonicalURI: formatItemLinkCanonicalURI(LinkKindContact, targetID, "", "", ""),
		}, nil
	}
	if err != nil {
		return ItemLinkResolution{}, err
	}
	return ItemLinkResolution{
		Status:       ItemLinkStatusLive,
		Kind:         LinkKindContact,
		TargetID:     contact.ID,
		Title:        contactDisplayTitle(contact.FirstName, contact.LastName, contact.Organization, contact.Card),
		CanonicalURI: formatItemLinkCanonicalURI(LinkKindContact, contact.ID, "", "", ""),
	}, nil
}

func resolveItemLinkTaskTx(
	ctx context.Context,
	q *sqlcgen.Queries,
	workspaceID, targetID string,
) (ItemLinkResolution, error) {
	target, err := resolveTaskTx(ctx, q, workspaceID, targetID)
	if errors.Is(err, ErrNotFound) {
		return ItemLinkResolution{
			Status:       ItemLinkStatusDeleted,
			Kind:         LinkKindTask,
			TargetID:     targetID,
			Title:        "",
			CanonicalURI: formatItemLinkCanonicalURI(LinkKindTask, targetID, "", "", ""),
		}, nil
	}
	if err != nil {
		return ItemLinkResolution{}, err
	}

	ref := FormatRef(target.TaskNumber)
	var parentRef string
	if target.ParentID.Valid && target.ParentID.String != "" {
		if parent, pErr := q.GetTaskByID(ctx, sqlcgen.GetTaskByIDParams{
			WorkspaceID: workspaceID,
			ID:          target.ParentID.String,
		}); pErr == nil {
			parentRef = FormatRef(parent.TaskNumber)
		}
	}

	status := ItemLinkStatusLive
	if target.DeletedAt.Valid {
		status = ItemLinkStatusTrashed
	}
	return ItemLinkResolution{
		Status:       status,
		Kind:         LinkKindTask,
		TargetID:     target.ID,
		Title:        strings.TrimSpace(target.Title),
		CanonicalURI: formatItemLinkCanonicalURI(LinkKindTask, ref, "", "", ""),
		Ref:          ref,
		ParentRef:    parentRef,
		Archived:     target.ArchivedAt.Valid,
	}, nil
}
