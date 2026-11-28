package auth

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
	CalendarBirthdaysHidden      bool                       `json:"calendar_birthdays_hidden" doc:"Hide the local read-only Birthdays Calendar."`
	CalendarDesktopNotifications bool                       `json:"calendar_desktop_notifications" doc:"Allow desktop Calendar reminders while an Outpost tab is open and browser permission is granted."`
	ShowHiddenFiles              bool                       `json:"show_hidden_files"`
	Shortcuts                    map[string]string          `json:"shortcuts"`
	ETag                         string                     `json:"etag"`
	UpdatedAt                    *time.Time                 `json:"updated_at,omitempty"`
}

type PreferencePatch struct {
	Theme                        *string                     `json:"theme,omitempty" enum:"graphite,cobalt,crimson,stone,evergreen,tokyo-night,catppuccin,nordic"`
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
	CalendarBirthdaysHidden      *bool                       `json:"calendar_birthdays_hidden,omitempty"`
	CalendarDesktopNotifications *bool                       `json:"calendar_desktop_notifications,omitempty"`
	ShowHiddenFiles              *bool                       `json:"show_hidden_files,omitempty"`
}

type PreferenceConflict struct {
	ETag      string
	UpdatedAt *time.Time
}

func (e *PreferenceConflict) Error() string { return "preferences have changed" }

var ErrIfMatchRequired = errors.New("If-Match header is required")

func readPreferences(ctx context.Context, q *sqlcgen.Queries, workspaceID string) (Preferences, int64, error) {
	prefs := Preferences{
		Theme: "graphite", Mode: "system", Surface: "inset", DriveLayout: "list", DriveRootLayout: "default",
		NotesLayout: "compact", NotesSort: "modified",
		NotesAttachmentDestination: NotesAttachmentDestination{Location: "note_folder"},
		NotesAttachmentSyntax:      "wiki",
		NotesAutoUpdateLinks:       true,
		CalendarWeekStart:          "sunday",
		CalendarTimeFormat:         "12h",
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
		if err := s.AuthorizeMutation(ctx, q, p, false, false); err != nil {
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
		if patch.CalendarBirthdaysHidden != nil {
			prefs.CalendarBirthdaysHidden = *patch.CalendarBirthdaysHidden
		}
		if patch.CalendarDesktopNotifications != nil {
			prefs.CalendarDesktopNotifications = *patch.CalendarDesktopNotifications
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
