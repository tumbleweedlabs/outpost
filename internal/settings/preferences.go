package settings

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

type NotesAttachmentDestination struct {
	Location string `json:"location" enum:"note_folder,same_folder,custom"`
	FolderID string `json:"folder_id,omitempty" doc:"Visible Drive folder ID for a custom destination. Omit for the Workspace root."`
}

type Preferences struct {
	Theme                        string                     `json:"theme"`
	Mode                         string                     `json:"mode"`
	Surface                      string                     `json:"surface"`
	DriveLayout                  string                     `json:"drive_layout" enum:"list,grid" doc:"Default Drive layout for folders without a media default or saved override."`
	DriveRootLayout              string                     `json:"drive_root_layout" enum:"default,list,grid" doc:"Layout override for All Files."`
	NotesLayout                  string                     `json:"notes_layout" enum:"compact,comfortable"`
	NotesSort                    string                     `json:"notes_sort" enum:"modified,name,created"`
	NotesAttachmentDestination   NotesAttachmentDestination `json:"notes_attachment_destination"`
	NotesAutoUpdateLinks         bool                       `json:"notes_auto_update_links" doc:"Update incoming links when renaming or moving items in Outpost."`
	NotesAttachmentSyntax        string                     `json:"notes_attachment_syntax" enum:"wiki,markdown"`
	NotesTemplatesFolderID       string                     `json:"notes_templates_folder_id,omitempty" doc:"Drive folder holding Markdown templates."`
	NotesDailyFolderID           string                     `json:"notes_daily_folder_id,omitempty" doc:"Destination inside a registered Note Folder. Defaults to the first registered Note Folder."`
	NotesDailyTemplateID         string                     `json:"notes_daily_template_id,omitempty" doc:"Markdown template used to start a new Daily Note."`
	CalendarWeekStart            string                     `json:"calendar_week_start" enum:"sunday,monday"`
	CalendarTimeFormat           string                     `json:"calendar_time_format" enum:"12h,24h"`
	CalendarTimezone             string                     `json:"calendar_timezone" doc:"IANA time zone name. An empty string uses the browser time zone."`
	CalendarBirthdaysEnabled     bool                       `json:"calendar_birthdays_enabled" doc:"Enable the local read-only Birthdays Calendar in Settings."`
	CalendarBirthdaysVisible     bool                       `json:"calendar_birthdays_visible" doc:"Show the Birthdays Calendar on the Calendar grid when enabled."`
	CalendarTasksEnabled         bool                       `json:"calendar_tasks_enabled" doc:"Enable the local read-only Tasks Calendar in Settings."`
	CalendarTasksVisible         bool                       `json:"calendar_tasks_visible" doc:"Show the Tasks Calendar on the Calendar grid when enabled."`
	CalendarDesktopNotifications bool                       `json:"calendar_desktop_notifications" doc:"Allow desktop Calendar reminders while an Outpost tab is open and browser permission is granted."`
	CalendarDefaultID            string                     `json:"calendar_default_id,omitempty" doc:"Default Calendar ID for new events and email invitations. Empty uses the first writable Calendar."`
	MailLayout                   string                     `json:"mail_layout" enum:"right_split,bottom_split,list" doc:"Desktop Email reading-pane layout."`
	MailDensity                  string                     `json:"mail_density" enum:"compact,comfortable" doc:"Email message list row density."`
	MailConversationGrouping     bool                       `json:"mail_conversation_grouping" doc:"Group replies into conversations in Email."`
	MailMarkReadDelay            string                     `json:"mail_mark_read_delay" enum:"short_pause,immediate,manual" doc:"When opening an unread email marks it read."`
	MailUndoSendSeconds          int                        `json:"mail_undo_send_seconds" enum:"0,5,10,30" doc:"Undo Send hold duration in seconds (0, 5, 10, or 30)."`
	MailBadgeMode                string                     `json:"mail_badge_mode" enum:"count,dot,off" doc:"Email rail unread badge style."`
	MailTabTitleCount            bool                       `json:"mail_tab_title_count" doc:"Show the Unified Inbox unread count in the browser tab title."`
	MailDesktopNotifications     bool                       `json:"mail_desktop_notifications" doc:"Allow desktop Email notifications while an Outpost tab is open and browser permission is granted."`
	MailInviteCalendarID         string                     `json:"mail_invite_calendar_id,omitempty" doc:"Last Calendar chosen when answering an email invitation."`
	MailStartupAccountID         string                     `json:"mail_startup_account_id,omitempty" doc:"Mail Account ID whose Inbox opens on fresh arrival in Email, and whose default identity is used for new messages. Empty means All Inboxes."`
	TasksAutoArchive             string                     `json:"tasks_auto_archive" enum:"1w,2w,1m,never" doc:"Auto-archive finished tasks in Done after this duration, or never."`
	TasksDefaultTimedReminder    string                     `json:"tasks_default_timed_reminder" enum:"none,at_time,5m,15m,30m,60m,1d" doc:"Default reminder for new tasks with a due time."`
	TasksDefaultDateReminder     string                     `json:"tasks_default_date_reminder" enum:"none,on_day,day_before" doc:"Default reminder for new date-only tasks."`
	TasksDateReminderTime        string                     `json:"tasks_date_reminder_time" pattern:"^([01][0-9]|2[0-3]):[0-5][0-9]$" doc:"Floating local clock time (HH:MM) for date-only task reminders."`
	TasksFloatShown              bool                       `json:"tasks_float_shown" doc:"Show the floating Task List across other Pillars."`
	TasksFloatSource             string                     `json:"tasks_float_source" doc:"List shown in the floating Task List: today, upcoming, inbox, or a Column ID (col_...) in this Workspace."`
	TasksDesktopNotifications    bool                       `json:"tasks_desktop_notifications" doc:"Allow desktop Task reminders while an Outpost tab is open and browser permission is granted."`
	TasksBadgeMode               string                     `json:"tasks_badge_mode" enum:"count,dot,off" doc:"Tasks rail due-today badge style."`
	ShowHiddenFiles              bool                       `json:"show_hidden_files"`
	Shortcuts                    map[string]string          `json:"shortcuts"`
	ETag                         string                     `json:"etag"`
	UpdatedAt                    *time.Time                 `json:"updated_at,omitempty"`
}

type PreferencePatch struct {
	Theme                        *string                     `json:"theme,omitempty" enum:"graphite,cobalt,crimson,stone,evergreen,tokyo-night,catppuccin,nordic,starship,retro-82,lumon,jade-horse,hackerman,ethereal"`
	Mode                         *string                     `json:"mode,omitempty" enum:"system,light,dark"`
	Surface                      *string                     `json:"surface,omitempty" enum:"inset,hybrid,flat"`
	DriveLayout                  *string                     `json:"drive_layout,omitempty" enum:"list,grid"`
	DriveRootLayout              *string                     `json:"drive_root_layout,omitempty" enum:"default,list,grid"`
	NotesLayout                  *string                     `json:"notes_layout,omitempty" enum:"compact,comfortable"`
	NotesSort                    *string                     `json:"notes_sort,omitempty" enum:"modified,name,created"`
	NotesAttachmentDestination   *NotesAttachmentDestination `json:"notes_attachment_destination,omitempty"`
	NotesAutoUpdateLinks         *bool                       `json:"notes_auto_update_links,omitempty"`
	NotesAttachmentSyntax        *string                     `json:"notes_attachment_syntax,omitempty" enum:"wiki,markdown"`
	NotesTemplatesFolderID       *string                     `json:"notes_templates_folder_id,omitempty" maxLength:"64" doc:"Drive folder ID. An empty string clears the folder."`
	NotesDailyFolderID           *string                     `json:"notes_daily_folder_id,omitempty" maxLength:"64" doc:"Daily Note destination ID. An empty string restores the default."`
	NotesDailyTemplateID         *string                     `json:"notes_daily_template_id,omitempty" maxLength:"64" doc:"Starter template ID. An empty string clears the starter."`
	CalendarWeekStart            *string                     `json:"calendar_week_start,omitempty" enum:"sunday,monday"`
	CalendarTimeFormat           *string                     `json:"calendar_time_format,omitempty" enum:"12h,24h"`
	CalendarTimezone             *string                     `json:"calendar_timezone,omitempty" maxLength:"128" doc:"IANA time zone name. An empty string restores the browser time zone."`
	CalendarBirthdaysEnabled     *bool                       `json:"calendar_birthdays_enabled,omitempty"`
	CalendarBirthdaysVisible     *bool                       `json:"calendar_birthdays_visible,omitempty"`
	CalendarTasksEnabled         *bool                       `json:"calendar_tasks_enabled,omitempty"`
	CalendarTasksVisible         *bool                       `json:"calendar_tasks_visible,omitempty"`
	CalendarDesktopNotifications *bool                       `json:"calendar_desktop_notifications,omitempty"`
	CalendarDefaultID            *string                     `json:"calendar_default_id,omitempty" maxLength:"64" doc:"Default Calendar ID for new events and email invitations. An empty string restores automatic selection."`
	MailLayout                   *string                     `json:"mail_layout,omitempty" enum:"right_split,bottom_split,list"`
	MailDensity                  *string                     `json:"mail_density,omitempty" enum:"compact,comfortable"`
	MailConversationGrouping     *bool                       `json:"mail_conversation_grouping,omitempty"`
	MailMarkReadDelay            *string                     `json:"mail_mark_read_delay,omitempty" enum:"short_pause,immediate,manual"`
	MailUndoSendSeconds          *int                        `json:"mail_undo_send_seconds,omitempty" enum:"0,5,10,30"`
	MailBadgeMode                *string                     `json:"mail_badge_mode,omitempty" enum:"count,dot,off"`
	MailTabTitleCount            *bool                       `json:"mail_tab_title_count,omitempty"`
	MailDesktopNotifications     *bool                       `json:"mail_desktop_notifications,omitempty"`
	MailInviteCalendarID         *string                     `json:"mail_invite_calendar_id,omitempty" maxLength:"64" doc:"Calendar ID for email invitations. An empty string clears the saved choice."`
	MailStartupAccountID         *string                     `json:"mail_startup_account_id,omitempty" maxLength:"64" doc:"Mail Account ID for startup inbox and default From address. An empty string restores All Inboxes."`
	TasksAutoArchive             *string                     `json:"tasks_auto_archive,omitempty" enum:"1w,2w,1m,never"`
	TasksDefaultTimedReminder    *string                     `json:"tasks_default_timed_reminder,omitempty" enum:"none,at_time,5m,15m,30m,60m,1d"`
	TasksDefaultDateReminder     *string                     `json:"tasks_default_date_reminder,omitempty" enum:"none,on_day,day_before"`
	TasksDateReminderTime        *string                     `json:"tasks_date_reminder_time,omitempty" pattern:"^([01][0-9]|2[0-3]):[0-5][0-9]$" maxLength:"5"`
	TasksFloatShown              *bool                       `json:"tasks_float_shown,omitempty"`
	TasksFloatSource             *string                     `json:"tasks_float_source,omitempty" maxLength:"64" doc:"List shown in the floating Task List: today, upcoming, inbox, or a Column ID (col_...) in this Workspace."`
	TasksDesktopNotifications    *bool                       `json:"tasks_desktop_notifications,omitempty"`
	TasksBadgeMode               *string                     `json:"tasks_badge_mode,omitempty" enum:"count,dot,off"`
	ShowHiddenFiles              *bool                       `json:"show_hidden_files,omitempty"`
}

type PreferenceConflict struct {
	ETag      string
	UpdatedAt *time.Time
}

func (e *PreferenceConflict) Error() string { return "preferences have changed" }

func readPreferences(ctx context.Context, q *sqlcgen.Queries, workspaceID string) (Preferences, int64, error) {
	prefs := Preferences{
		Theme: "graphite", Mode: "system", Surface: "inset", DriveLayout: "list", DriveRootLayout: "default",
		NotesLayout: "compact", NotesSort: "modified",
		NotesAttachmentDestination: NotesAttachmentDestination{Location: "note_folder"},
		NotesAttachmentSyntax:      "wiki",
		NotesAutoUpdateLinks:       true,
		CalendarWeekStart:          "sunday",
		CalendarTimeFormat:         "12h",
		CalendarBirthdaysEnabled:   true,
		CalendarBirthdaysVisible:   true,
		CalendarTasksEnabled:       true,
		CalendarTasksVisible:       true,
		MailLayout:                 "right_split",
		MailDensity:                "compact",
		MailConversationGrouping:   true,
		MailMarkReadDelay:          "short_pause",
		MailUndoSendSeconds:        5,
		MailBadgeMode:              "count",
		TasksAutoArchive:           "2w",
		TasksDefaultTimedReminder:  "at_time",
		TasksDefaultDateReminder:   "none",
		TasksDateReminderTime:      "09:00",
		TasksFloatShown:            true,
		TasksFloatSource:           "today",
		TasksBadgeMode:             "count",
		Shortcuts:                  map[string]string{}, ETag: preferenceETag(0),
	}
	row, err := q.GetPreferences(ctx, workspaceID)
	if errors.Is(err, sql.ErrNoRows) {
		return prefs, 0, nil
	}
	if err != nil {
		return prefs, 0, err
	}
	if err := json.Unmarshal([]byte(row.Document), &prefs); err != nil {
		return prefs, 0, err
	}
	var legacy struct {
		CalendarBirthdaysHidden  *bool `json:"calendar_birthdays_hidden"`
		CalendarBirthdaysVisible *bool `json:"calendar_birthdays_visible"`
		CalendarBirthdaysEnabled *bool `json:"calendar_birthdays_enabled"`
	}
	if err := json.Unmarshal([]byte(row.Document), &legacy); err != nil {
		return prefs, 0, err
	}
	if legacy.CalendarBirthdaysVisible == nil && legacy.CalendarBirthdaysHidden != nil && *legacy.CalendarBirthdaysHidden {
		prefs.CalendarBirthdaysVisible = false
		if legacy.CalendarBirthdaysEnabled == nil {
			prefs.CalendarBirthdaysEnabled = true
		}
	}
	if strings.HasPrefix(prefs.TasksFloatSource, string(id.PrefixTaskColumn)+"_") {
		if _, err := q.GetTaskColumn(ctx, sqlcgen.GetTaskColumnParams{
			WorkspaceID: workspaceID,
			ID:          prefs.TasksFloatSource,
		}); errors.Is(err, sql.ErrNoRows) {
			prefs.TasksFloatSource = "today"
		} else if err != nil {
			return prefs, 0, err
		}
	}
	prefs.ETag = preferenceETag(row.Revision)
	updatedAt, err := parseTimestamp(row.UpdatedAt)
	prefs.UpdatedAt = &updatedAt
	return prefs, row.Revision, err
}

func preferenceETag(revision int64) string {
	return strconv.Quote("preferences-" + strconv.FormatInt(revision, 10))
}

func (s *Service) Preferences(ctx context.Context, workspaceID string) (Preferences, error) {
	prefs, _, err := readPreferences(ctx, s.store.Queries(), workspaceID)
	return prefs, err
}

func (s *Service) UpdatePreferences(ctx context.Context, p *authctx.Principal, ifMatch string, patch PreferencePatch, shortcuts *map[string]string) (Preferences, error) {
	if shortcuts != nil {
		if strings.TrimSpace(ifMatch) == "" {
			return Preferences{}, ErrIfMatchRequired
		}
		if *shortcuts == nil || len(*shortcuts) > 256 {
			return Preferences{}, fmt.Errorf("%w: shortcuts must be an object with at most 256 bindings", ErrValidation)
		}
		for action, binding := range *shortcuts {
			if strings.TrimSpace(action) == "" || len(action) > 128 || len(binding) > 128 {
				return Preferences{}, fmt.Errorf("%w: invalid shortcut action or binding", ErrValidation)
			}
		}
	}
	var prefs Preferences
	var change wsync.Change
	err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := s.authorizeMutation(ctx, q, p, false, false); err != nil {
			return err
		}
		var revision int64
		var err error
		prefs, revision, err = readPreferences(ctx, q, p.WorkspaceID)
		if err != nil {
			return err
		}
		if ifMatch != "" && !matchesPreferences(ifMatch, prefs.ETag) {
			return &PreferenceConflict{ETag: prefs.ETag, UpdatedAt: prefs.UpdatedAt}
		}
		if patch.Theme != nil {
			if !isValidTheme(*patch.Theme) {
				return fmt.Errorf("%w: invalid theme", ErrValidation)
			}
			prefs.Theme = *patch.Theme
		}
		if patch.Mode != nil {
			prefs.Mode = *patch.Mode
		}
		if patch.Surface != nil {
			prefs.Surface = *patch.Surface
		}
		if patch.DriveLayout != nil {
			prefs.DriveLayout = *patch.DriveLayout
		}
		if patch.DriveRootLayout != nil {
			prefs.DriveRootLayout = *patch.DriveRootLayout
		}
		if patch.NotesLayout != nil {
			prefs.NotesLayout = *patch.NotesLayout
		}
		if patch.NotesSort != nil {
			prefs.NotesSort = *patch.NotesSort
		}
		if destination := patch.NotesAttachmentDestination; destination != nil {
			switch destination.Location {
			case "note_folder", "same_folder":
				if destination.FolderID != "" {
					return fmt.Errorf("%w: a folder ID is only allowed for a custom attachment destination", ErrValidation)
				}
			case "custom":
				if destination.FolderID != "" {
					row, err := q.GetVisibleDriveItem(ctx, sqlcgen.GetVisibleDriveItemParams{WorkspaceID: p.WorkspaceID, ID: destination.FolderID})
					if errors.Is(err, sql.ErrNoRows) || (err == nil && row.Kind != "folder") {
						return ErrNotFound
					}
					if err != nil {
						return err
					}
				}
			default:
				return fmt.Errorf("%w: invalid Notes attachment destination", ErrValidation)
			}
			prefs.NotesAttachmentDestination = *destination
		}
		if patch.NotesAutoUpdateLinks != nil {
			prefs.NotesAutoUpdateLinks = *patch.NotesAutoUpdateLinks
		}
		if patch.NotesAttachmentSyntax != nil {
			prefs.NotesAttachmentSyntax = *patch.NotesAttachmentSyntax
		}
		if patch.NotesTemplatesFolderID != nil && *patch.NotesTemplatesFolderID != prefs.NotesTemplatesFolderID {
			prefs.NotesTemplatesFolderID = *patch.NotesTemplatesFolderID
			prefs.NotesDailyTemplateID = ""
		}
		if patch.NotesDailyFolderID != nil {
			prefs.NotesDailyFolderID = *patch.NotesDailyFolderID
		}
		if patch.NotesDailyTemplateID != nil {
			prefs.NotesDailyTemplateID = *patch.NotesDailyTemplateID
		}
		if patch.CalendarWeekStart != nil {
			prefs.CalendarWeekStart = *patch.CalendarWeekStart
		}
		if patch.CalendarTimeFormat != nil {
			prefs.CalendarTimeFormat = *patch.CalendarTimeFormat
		}
		if zone := patch.CalendarTimezone; zone != nil {
			if *zone != "" {
				if _, err := time.LoadLocation(*zone); err != nil || *zone == "Local" {
					return fmt.Errorf("%w: invalid Calendar time zone", ErrValidation)
				}
			}
			prefs.CalendarTimezone = *zone
		}
		if patch.CalendarBirthdaysEnabled != nil {
			prefs.CalendarBirthdaysEnabled = *patch.CalendarBirthdaysEnabled
		}
		if patch.CalendarBirthdaysVisible != nil {
			prefs.CalendarBirthdaysVisible = *patch.CalendarBirthdaysVisible
		}
		if patch.CalendarTasksEnabled != nil {
			prefs.CalendarTasksEnabled = *patch.CalendarTasksEnabled
		}
		if patch.CalendarTasksVisible != nil {
			prefs.CalendarTasksVisible = *patch.CalendarTasksVisible
		}
		if patch.CalendarDesktopNotifications != nil {
			prefs.CalendarDesktopNotifications = *patch.CalendarDesktopNotifications
		}
		if calID := patch.CalendarDefaultID; calID != nil {
			if *calID != "" {
				cal, err := q.GetCalendar(ctx, sqlcgen.GetCalendarParams{WorkspaceID: p.WorkspaceID, ID: *calID})
				if errors.Is(err, sql.ErrNoRows) {
					return ErrNotFound
				}
				if err != nil {
					return err
				}
				if cal.ReadOnly {
					return fmt.Errorf("%w: default Calendar must be writable", ErrValidation)
				}
			}
			prefs.CalendarDefaultID = *calID
		}
		if patch.MailLayout != nil {
			switch *patch.MailLayout {
			case "right_split", "bottom_split", "list":
				prefs.MailLayout = *patch.MailLayout
			default:
				return fmt.Errorf("%w: invalid Mail layout", ErrValidation)
			}
		}
		if patch.MailDensity != nil {
			switch *patch.MailDensity {
			case "compact", "comfortable":
				prefs.MailDensity = *patch.MailDensity
			default:
				return fmt.Errorf("%w: invalid Mail density", ErrValidation)
			}
		}
		if patch.MailConversationGrouping != nil {
			prefs.MailConversationGrouping = *patch.MailConversationGrouping
		}
		if patch.MailMarkReadDelay != nil {
			switch *patch.MailMarkReadDelay {
			case "short_pause", "immediate", "manual":
				prefs.MailMarkReadDelay = *patch.MailMarkReadDelay
			default:
				return fmt.Errorf("%w: invalid Mail mark-as-read delay", ErrValidation)
			}
		}
		if patch.MailUndoSendSeconds != nil {
			switch *patch.MailUndoSendSeconds {
			case 0, 5, 10, 30:
				prefs.MailUndoSendSeconds = *patch.MailUndoSendSeconds
			default:
				return fmt.Errorf("%w: undo send delay must be 0, 5, 10, or 30 seconds", ErrValidation)
			}
		}
		if patch.MailBadgeMode != nil {
			switch *patch.MailBadgeMode {
			case "count", "dot", "off":
				prefs.MailBadgeMode = *patch.MailBadgeMode
			default:
				return fmt.Errorf("%w: invalid Mail badge mode", ErrValidation)
			}
		}
		if patch.MailTabTitleCount != nil {
			prefs.MailTabTitleCount = *patch.MailTabTitleCount
		}
		if patch.MailDesktopNotifications != nil {
			prefs.MailDesktopNotifications = *patch.MailDesktopNotifications
		}
		if calID := patch.MailInviteCalendarID; calID != nil {
			if *calID != "" {
				cal, err := q.GetCalendar(ctx, sqlcgen.GetCalendarParams{WorkspaceID: p.WorkspaceID, ID: *calID})
				if errors.Is(err, sql.ErrNoRows) {
					return ErrNotFound
				}
				if err != nil {
					return err
				}
				if cal.ReadOnly {
					return fmt.Errorf("%w: invitation Calendar must be writable", ErrValidation)
				}
			}
			prefs.MailInviteCalendarID = *calID
		}
		if accountID := patch.MailStartupAccountID; accountID != nil {
			if *accountID != "" {
				if _, err := q.GetMailAccount(ctx, sqlcgen.GetMailAccountParams{WorkspaceID: p.WorkspaceID, ID: *accountID}); errors.Is(err, sql.ErrNoRows) {
					return ErrNotFound
				} else if err != nil {
					return err
				}
			}
			prefs.MailStartupAccountID = *accountID
		}
		if patch.TasksAutoArchive != nil {
			switch *patch.TasksAutoArchive {
			case "1w", "2w", "1m", "never":
				prefs.TasksAutoArchive = *patch.TasksAutoArchive
			default:
				return fmt.Errorf("%w: invalid Tasks auto-archive duration", ErrValidation)
			}
		}
		if patch.TasksDefaultTimedReminder != nil {
			switch *patch.TasksDefaultTimedReminder {
			case "none", "at_time", "5m", "15m", "30m", "60m", "1d":
				prefs.TasksDefaultTimedReminder = *patch.TasksDefaultTimedReminder
			default:
				return fmt.Errorf("%w: invalid Tasks default timed reminder", ErrValidation)
			}
		}
		if patch.TasksDefaultDateReminder != nil {
			switch *patch.TasksDefaultDateReminder {
			case "none", "on_day", "day_before":
				prefs.TasksDefaultDateReminder = *patch.TasksDefaultDateReminder
			default:
				return fmt.Errorf("%w: invalid Tasks default date reminder", ErrValidation)
			}
		}
		if patch.TasksDateReminderTime != nil {
			if !isValidClockTime(*patch.TasksDateReminderTime) {
				return fmt.Errorf("%w: invalid Tasks date reminder time", ErrValidation)
			}
			prefs.TasksDateReminderTime = *patch.TasksDateReminderTime
		}
		if patch.TasksFloatShown != nil {
			prefs.TasksFloatShown = *patch.TasksFloatShown
		}
		if src := patch.TasksFloatSource; src != nil {
			switch *src {
			case "today", "upcoming", "inbox":
				prefs.TasksFloatSource = *src
			default:
				if !strings.HasPrefix(*src, string(id.PrefixTaskColumn)+"_") {
					return fmt.Errorf("%w: invalid Tasks float source", ErrValidation)
				}
				if _, err := q.GetTaskColumn(ctx, sqlcgen.GetTaskColumnParams{
					WorkspaceID: p.WorkspaceID,
					ID:          *src,
				}); errors.Is(err, sql.ErrNoRows) {
					return ErrNotFound
				} else if err != nil {
					return err
				}
				prefs.TasksFloatSource = *src
			}
		}
		if patch.TasksDesktopNotifications != nil {
			prefs.TasksDesktopNotifications = *patch.TasksDesktopNotifications
		}
		if patch.TasksBadgeMode != nil {
			switch *patch.TasksBadgeMode {
			case "count", "dot", "off":
				prefs.TasksBadgeMode = *patch.TasksBadgeMode
			default:
				return fmt.Errorf("%w: invalid Tasks badge mode", ErrValidation)
			}
		}
		if patch.ShowHiddenFiles != nil {
			prefs.ShowHiddenFiles = *patch.ShowHiddenFiles
		}
		if shortcuts != nil {
			prefs.Shortcuts = *shortcuts
		}
		now := s.clock.Now().UTC()
		prefs.UpdatedAt = &now
		prefs.ETag = preferenceETag(revision + 1)
		raw, err := json.Marshal(prefs)
		if err != nil {
			return err
		}
		if err := q.SavePreferences(ctx, sqlcgen.SavePreferencesParams{
			WorkspaceID: p.WorkspaceID, Document: string(raw), Revision: revision + 1, UpdatedAt: db.FormatTime(now),
		}); err != nil {
			return err
		}
		change, err = wsync.AppendChangeTx(ctx, q, s.clock, wsync.AppendInput{
			WorkspaceID: p.WorkspaceID, Pillar: "settings", ResourceType: "preferences", ResourceID: p.UserID,
			Op: wsync.OpUpsert, ETag: prefs.ETag,
		})
		return err
	})
	if err == nil && s.onWorkspaceChange != nil {
		s.onWorkspaceChange(change)
	}
	return prefs, err
}

func isValidClockTime(raw string) bool {
	if len(raw) != 5 || raw[2] != ':' {
		return false
	}
	for _, i := range []int{0, 1, 3, 4} {
		if raw[i] < '0' || raw[i] > '9' {
			return false
		}
	}
	hh := int(raw[0]-'0')*10 + int(raw[1]-'0')
	mm := int(raw[3]-'0')*10 + int(raw[4]-'0')
	return hh <= 23 && mm <= 59
}

func isValidTheme(theme string) bool {
	switch theme {
	case "graphite", "cobalt", "crimson", "stone", "evergreen", "tokyo-night", "catppuccin", "nordic",
		"starship", "retro-82", "lumon", "jade-horse", "hackerman", "ethereal":
		return true
	default:
		return false
	}
}

func matchesPreferences(header, etag string) bool {
	if strings.TrimSpace(header) == "*" {
		return true
	}
	for candidate := range strings.SplitSeq(header, ",") {
		if strings.TrimSpace(candidate) == etag {
			return true
		}
	}
	return false
}
