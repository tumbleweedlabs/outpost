package mail

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"reflect"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/danielgtaylor/huma/v2"

	"github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
)

// ErrCalendarNotFound indicates the Calendar named by a draft's calendar_invite
// does not exist in the caller's Workspace.
var ErrCalendarNotFound = errors.New("Calendar not found.")

// Calendar event creation states for Mail-composer meeting invites.
const (
	CalendarEventStateNone    = "none"
	CalendarEventStatePending = "pending"
	CalendarEventStateCreated = "created"
	CalendarEventStateSkipped = "skipped"
)

const (
	maxDraftInviteLocationBytes = 512
	maxDraftInviteURLBytes      = 2048
	maxDraftInviteTimezoneBytes = 128
	maxDraftInviteTimeBytes     = 64
)

// MailDraftCalendarInvite is the optional meeting invitation attached to a Mail
// draft ("Outlook flow"). When present, sending the draft builds one canonical
// iCalendar VEVENT shared by SMTP and Calendar, emits the iMIP email, and
// creates the local Calendar event idempotently after SMTP acceptance.
type MailDraftCalendarInvite struct {
	CalendarID    string                   `json:"calendar_id,omitempty" maxLength:"64" doc:"Target local, writable Calendar ID (cal_...) where the event will be saved after sending."`
	Start         string                   `json:"start,omitempty" maxLength:"64" doc:"Event start date (YYYY-MM-DD when all_day is true) or local wall time (YYYY-MM-DDTHH:MM or YYYY-MM-DDTHH:MM:SS)."`
	End           string                   `json:"end,omitempty" maxLength:"64" doc:"Exclusive event end date (YYYY-MM-DD when all_day is true) or local wall time (YYYY-MM-DDTHH:MM or YYYY-MM-DDTHH:MM:SS)."`
	AllDay        bool                     `json:"all_day,omitempty" doc:"Whether this is an all-day event (date-only start and exclusive end)."`
	Timezone      string                   `json:"timezone,omitempty" maxLength:"128" doc:"IANA time zone for timed events. Ignored for all-day events."`
	Location      string                   `json:"location,omitempty" maxLength:"512" doc:"Optional event location."`
	ConferenceURL string                   `json:"conference_url,omitempty" maxLength:"2048" doc:"Optional HTTP or HTTPS video meeting link stored as RFC 7986 CONFERENCE."`
	Recurrence    *calendar.RecurrenceRule `json:"recurrence,omitempty" doc:"Optional recurrence schedule for repeating invitations."`
}

// OptionalCalendarInvite distinguishes an omitted calendar_invite field on
// draft update (Set == false, preserve existing invite) from an explicit null
// (Set == true, Value == nil, clear invite) or an invite object (Set == true,
// Value != nil, set/replace invite).
type OptionalCalendarInvite struct {
	Set   bool
	Value *MailDraftCalendarInvite
}

func (o *OptionalCalendarInvite) UnmarshalJSON(data []byte) error {
	o.Set = true
	if bytes.Equal(bytes.TrimSpace(data), []byte("null")) {
		o.Value = nil
		return nil
	}
	var inv MailDraftCalendarInvite
	if err := json.Unmarshal(data, &inv); err != nil {
		return err
	}
	o.Value = &inv
	return nil
}

func (OptionalCalendarInvite) Schema(r huma.Registry) *huma.Schema {
	ref := r.Schema(reflect.TypeFor[MailDraftCalendarInvite](), true, "")
	return &huma.Schema{
		OneOf: []*huma.Schema{
			ref,
			{Type: "null"},
		},
		Description: "Optional meeting invite to send with this draft. Omit to keep the existing invite on update; send null to remove it.",
	}
}

// CalendarEventCreator creates the local Calendar event for a Mail-composer
// invitation after SMTP has accepted the email. Wired by internal/app onto
// calendar.Service so Mail and Calendar keep their package boundaries clean.
type CalendarEventCreator interface {
	CreateInviteEvent(ctx context.Context, in CreateInviteEventInput) (CreateInviteEventResult, error)
}

// CreateInviteEventInput holds everything needed to create (or idempotently
// find) the local Calendar event and link it back to the sent email.
type CreateInviteEventInput struct {
	WorkspaceID     string
	UserID          string
	CalendarID      string
	RawICal         string
	MailAccountID   string
	MessageIDHeader string
	Subject         string
	Sender          string
	SentAt          string
}

// CreateInviteEventResult reports whether the local Calendar event was created
// (or already existed) or skipped because no local writable Calendar remained.
type CreateInviteEventResult struct {
	EventID string
	Skipped bool
}

func normalizeCalendarInvite(inv *MailDraftCalendarInvite, baseErr error, requireComplete bool) (*MailDraftCalendarInvite, error) {
	if inv == nil {
		return nil, nil
	}
	out := *inv
	if !utf8.ValidString(out.CalendarID) || !utf8.ValidString(out.Start) || !utf8.ValidString(out.End) ||
		!utf8.ValidString(out.Timezone) || !utf8.ValidString(out.Location) || !utf8.ValidString(out.ConferenceURL) {
		return nil, fmt.Errorf("%w: the calendar invite text is not valid UTF-8", baseErr)
	}
	out.CalendarID = strings.TrimSpace(out.CalendarID)
	out.Start = strings.TrimSpace(out.Start)
	out.End = strings.TrimSpace(out.End)
	out.Timezone = strings.TrimSpace(out.Timezone)
	out.Location = strings.ReplaceAll(strings.TrimSpace(out.Location), "\r\n", "\n")
	out.ConferenceURL = strings.TrimSpace(out.ConferenceURL)

	if len(out.Start) > maxDraftInviteTimeBytes || len(out.End) > maxDraftInviteTimeBytes {
		return nil, fmt.Errorf("%w: the invite start or end time is too long", baseErr)
	}
	if len(out.Timezone) > maxDraftInviteTimezoneBytes {
		return nil, fmt.Errorf("%w: the time zone is too long", baseErr)
	}
	if len(out.Location) > maxDraftInviteLocationBytes || strings.ContainsAny(out.Location, "\r\x00") {
		return nil, fmt.Errorf("%w: invalid invite location", baseErr)
	}
	if len(out.ConferenceURL) > maxDraftInviteURLBytes {
		return nil, fmt.Errorf("%w: the video meeting link is too long", baseErr)
	}
	if out.AllDay {
		out.Timezone = ""
	}
	if out.ConferenceURL != "" {
		cleaned := calendar.CleanConferenceURL(out.ConferenceURL)
		if cleaned == "" {
			return nil, fmt.Errorf("%w: enter an HTTP or HTTPS video meeting link without credentials", baseErr)
		}
		out.ConferenceURL = cleaned
	}
	if err := calendar.ValidateOrganizerInviteTiming(out.Start, out.End, out.AllDay, out.Timezone, requireComplete); err != nil {
		return nil, fmt.Errorf("%w: %s", baseErr, err.Error())
	}
	if out.Recurrence != nil {
		r := *out.Recurrence
		r.Frequency = strings.ToLower(strings.TrimSpace(r.Frequency))
		r.MonthlyBy = strings.ToLower(strings.TrimSpace(r.MonthlyBy))
		r.Until = strings.TrimSpace(r.Until)
		if len(r.Weekdays) > 0 {
			days := make([]string, len(r.Weekdays))
			for i, d := range r.Weekdays {
				days[i] = strings.ToUpper(strings.TrimSpace(d))
			}
			r.Weekdays = days
		}
		if r.Frequency == "" {
			r.Frequency = "none"
		}
		if err := calendar.ValidateRecurrenceRuleShape(r); err != nil {
			return nil, fmt.Errorf("%w: %s", baseErr, err.Error())
		}
		if r.Frequency == "none" {
			out.Recurrence = nil
		} else {
			out.Recurrence = &r
		}
	}
	return &out, nil
}

// workspaceCalendarTimezoneTx reads the Workspace's preferred IANA time zone
// (calendar_timezone) or returns "UTC" when unset or invalid.
func workspaceCalendarTimezoneTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string) (string, error) {
	row, err := q.GetPreferences(ctx, workspaceID)
	if errors.Is(err, sql.ErrNoRows) {
		return "UTC", nil
	}
	if err != nil {
		return "", err
	}
	var doc struct {
		CalendarTimezone string `json:"calendar_timezone"`
	}
	if json.Unmarshal([]byte(row.Document), &doc) == nil {
		tz := strings.TrimSpace(doc.CalendarTimezone)
		if tz != "" && tz != "Local" {
			if _, err := time.LoadLocation(tz); err == nil {
				return tz, nil
			}
		}
	}
	return "UTC", nil
}

func requireLocalWritableCalendarTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, calendarID string, baseErr error, required bool) error {
	calendarID = strings.TrimSpace(calendarID)
	if calendarID == "" {
		if required {
			return fmt.Errorf("%w: choose a local, writable Calendar for this invite", baseErr)
		}
		return nil
	}
	if !id.IsValid(id.PrefixCalendar, calendarID) {
		return ErrCalendarNotFound
	}
	cal, err := q.GetCalendar(ctx, sqlcgen.GetCalendarParams{WorkspaceID: workspaceID, ID: calendarID})
	if errors.Is(err, sql.ErrNoRows) {
		return ErrCalendarNotFound
	}
	if err != nil {
		return err
	}
	if cal.ReadOnly || cal.SyncConnectionID.Valid {
		return fmt.Errorf("%w: choose a local, writable Calendar for this invite", baseErr)
	}
	return nil
}

func encodeCalendarInvite(inv *MailDraftCalendarInvite) string {
	if inv == nil {
		return ""
	}
	b, err := json.Marshal(inv)
	if err != nil {
		return ""
	}
	return string(b)
}

func decodeCalendarInvite(raw string) *MailDraftCalendarInvite {
	if strings.TrimSpace(raw) == "" {
		return nil
	}
	var inv MailDraftCalendarInvite
	if err := json.Unmarshal([]byte(raw), &inv); err != nil {
		return nil
	}
	return &inv
}

func draftInviteDescription(draft sqlcgen.MailDraft) string {
	if draft.PlainText {
		return stripPlainTextSignature(draft.BodyText)
	}
	return composeDescriptionWithoutSignature(draft.BodyHtml)
}

// buildDraftCalendarInvite builds the canonical organizer VEVENT once at queue
// time and derives the emailed METHOD:REQUEST iMIP payload from that exact
// object so SMTP and Calendar share identical UID, ORGANIZER, and SEQUENCE:0.
// For timed invites with no explicit timezone, defaultTimezone (falling back to
// "UTC") is used so invites are never emitted as floating times.
func buildDraftCalendarInvite(
	draft sqlcgen.MailDraft,
	draftRes MailDraftResource,
	from MailAddress,
	defaultTimezone string,
	now time.Time,
) (canonicalICal string, imipRequest []byte, err error) {
	rawInvite := draftRes.CalendarInvite
	if rawInvite != nil && !rawInvite.AllDay && strings.TrimSpace(rawInvite.Timezone) == "" {
		copied := *rawInvite
		tz := strings.TrimSpace(defaultTimezone)
		if tz == "" {
			tz = "UTC"
		}
		copied.Timezone = tz
		rawInvite = &copied
	}
	invite, err := normalizeCalendarInvite(rawInvite, ErrInvalidCompose, true)
	if err != nil {
		return "", nil, err
	}
	if len(draftRes.To) == 0 && len(draftRes.Cc) == 0 {
		return "", nil, fmt.Errorf("%w: add at least one To or Cc recipient for a calendar invite", ErrInvalidCompose)
	}
	checkedFrom, err := checkAddress(from)
	if err != nil {
		return "", nil, err
	}
	attendees := make([]calendar.OrganizerInviteAttendee, 0, len(draftRes.To)+len(draftRes.Cc))
	for _, a := range draftRes.To {
		checked, err := checkAddress(a)
		if err != nil {
			return "", nil, err
		}
		attendees = append(attendees, calendar.OrganizerInviteAttendee{
			Name:     checked.Name,
			Address:  checked.Address,
			Optional: false,
		})
	}
	for _, a := range draftRes.Cc {
		checked, err := checkAddress(a)
		if err != nil {
			return "", nil, err
		}
		attendees = append(attendees, calendar.OrganizerInviteAttendee{
			Name:     checked.Name,
			Address:  checked.Address,
			Optional: true,
		})
	}
	eventUID, err := id.New(id.PrefixEvent)
	if err != nil {
		return "", nil, err
	}
	payload, err := calendar.BuildOrganizerInviteEvent(calendar.OrganizerInviteInput{
		UID:           eventUID,
		Summary:       cleanHeaderText(draft.Subject),
		Start:         invite.Start,
		End:           invite.End,
		AllDay:        invite.AllDay,
		Timezone:      invite.Timezone,
		Location:      invite.Location,
		Description:   draftInviteDescription(draft),
		ConferenceURL: invite.ConferenceURL,
		Recurrence:    invite.Recurrence,
		Organizer:     calendar.Party{Name: checkedFrom.Name, Address: checkedFrom.Address},
		Attendees:     attendees,
		Now:           now,
	})
	if err != nil {
		return "", nil, fmt.Errorf("%w: %s", ErrInvalidCompose, err.Error())
	}
	imip, err := calendar.BuildRequest(payload.Raw)
	if err != nil {
		return "", nil, fmt.Errorf("%w: %s", ErrInvalidCompose, err.Error())
	}
	return payload.Raw, imip, nil
}
