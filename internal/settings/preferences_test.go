package settings

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/crypto"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
)

func TestThemeValidationMatchesOpenAPIEnum(t *testing.T) {
	t.Parallel()

	wantThemes := []string{
		"graphite", "cobalt", "crimson", "stone", "evergreen", "tokyo-night", "catppuccin", "nordic",
		"starship", "retro-82", "lumon", "jade-horse", "hackerman", "ethereal",
	}

	field, ok := reflect.TypeOf(PreferencePatch{}).FieldByName("Theme")
	if !ok {
		t.Fatal("PreferencePatch.Theme field not found")
	}
	enumTag := field.Tag.Get("enum")
	enumValues := strings.Split(enumTag, ",")
	if len(enumValues) != len(wantThemes) {
		t.Fatalf("PreferencePatch.Theme enum has %d values (%q), want %d", len(enumValues), enumTag, len(wantThemes))
	}
	for i, want := range wantThemes {
		if enumValues[i] != want {
			t.Errorf("enum[%d] = %q, want %q", i, enumValues[i], want)
		}
		if !isValidTheme(want) {
			t.Errorf("isValidTheme(%q) = false, want true", want)
		}
	}

	for _, bad := range []string{"", "nord", "nordic-frost", "catppuccin-latte", "retro82", "unknown"} {
		if isValidTheme(bad) {
			t.Errorf("isValidTheme(%q) = true, want false", bad)
		}
	}
}

type prefTestEnv struct {
	store *db.Store
	svc   *Service
	clock *clock.FakeClock
}

func newPrefTestEnv(t *testing.T) *prefTestEnv {
	t.Helper()
	ctx := t.Context()
	dataDir := t.TempDir()
	fc := clock.NewFake(time.Date(2026, 12, 6, 12, 0, 0, 0, time.UTC))

	cfg, err := config.Resolve(config.Input{Env: map[string]string{
		"OUTPOST_DATA_DIR":   dataDir,
		"OUTPOST_PUBLIC_URL": "https://outpost.example.test",
		"OUTPOST_MASTER_KEY": base64.StdEncoding.EncodeToString([]byte("0123456789abcdef0123456789abcdef")),
	}})
	if err != nil {
		t.Fatalf("config.Resolve: %v", err)
	}
	store, err := db.Open(ctx, db.OpenOptions{DataDir: dataDir, Clock: fc})
	if err != nil {
		t.Fatalf("db.Open: %v", err)
	}
	t.Cleanup(func() { _ = store.Close() })
	if err := store.Migrate(ctx); err != nil {
		t.Fatalf("db.Migrate: %v", err)
	}
	ring, err := crypto.LoadKeyRingWithAutoGenerate(cfg.MasterKey, cfg.MasterKeyFile, cfg.DataDir, true)
	if err != nil {
		t.Fatalf("LoadKeyRingWithAutoGenerate: %v", err)
	}
	cryptoSvc, err := crypto.NewService(store, ring, fc)
	if err != nil {
		t.Fatalf("crypto.NewService: %v", err)
	}
	t.Cleanup(cryptoSvc.Close)
	if err := cryptoSvc.EnsureInstanceDEK(ctx); err != nil {
		t.Fatalf("EnsureInstanceDEK: %v", err)
	}
	svc, err := NewService(Options{
		Store:             store,
		Crypto:            cryptoSvc,
		Clock:             fc,
		Config:            func() *config.Config { return cfg },
		AuthorizeMutation: func(context.Context, *sqlcgen.Queries, *authctx.Principal, bool, bool) error { return nil },
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	return &prefTestEnv{store: store, svc: svc, clock: fc}
}

func (e *prefTestEnv) createWorkspace(t *testing.T, slug string) *authctx.Principal {
	t.Helper()
	ctx := t.Context()
	now := db.FormatTime(e.clock.Now().UTC())
	userID := id.MustNew(id.PrefixUser)
	wsID := "ws_" + slug
	if _, err := e.store.Writer().ExecContext(ctx, `
		INSERT INTO users (id, email, username, display_name, status, storage_slug, created_at, updated_at)
		VALUES (?, ?, ?, ?, 'active', ?, ?, ?)`,
		userID, slug+"@example.test", slug, slug, slug, now, now,
	); err != nil {
		t.Fatalf("insert user %s: %v", slug, err)
	}
	if _, err := e.store.Writer().ExecContext(ctx, `
		INSERT INTO workspaces (id, user_id, created_at) VALUES (?, ?, ?)`,
		wsID, userID, now,
	); err != nil {
		t.Fatalf("insert workspace %s: %v", slug, err)
	}
	return &authctx.Principal{UserID: userID, WorkspaceID: wsID, AuthKind: authctx.AuthKindSession}
}

func (e *prefTestEnv) insertTaskColumn(t *testing.T, workspaceID, name, role, pos string) string {
	t.Helper()
	now := db.FormatTime(e.clock.Now().UTC())
	colID := id.MustNew(id.PrefixTaskColumn)
	if err := e.store.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		_, err := q.InsertTaskColumn(ctx, sqlcgen.InsertTaskColumnParams{
			ID:          colID,
			WorkspaceID: workspaceID,
			Name:        name,
			Role:        role,
			Position:    pos,
			CreatedAt:   now,
			UpdatedAt:   now,
		})
		return err
	}); err != nil {
		t.Fatalf("InsertTaskColumn: %v", err)
	}
	return colID
}

func (e *prefTestEnv) saveRawPreferences(t *testing.T, workspaceID, document string, revision int64) {
	t.Helper()
	now := db.FormatTime(e.clock.Now().UTC())
	if err := e.store.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		return q.SavePreferences(ctx, sqlcgen.SavePreferencesParams{
			WorkspaceID: workspaceID,
			Document:    document,
			Revision:    revision,
			UpdatedAt:   now,
		})
	}); err != nil {
		t.Fatalf("SavePreferences(%s): %v", workspaceID, err)
	}
}

func TestTasksAndTwoLevelCalendarPreferenceDefaults(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	env := newPrefTestEnv(t)
	alice := env.createWorkspace(t, "alice")

	prefs, err := env.svc.Preferences(ctx, alice.WorkspaceID)
	if err != nil {
		t.Fatalf("Preferences: %v", err)
	}

	if !prefs.CalendarBirthdaysEnabled || !prefs.CalendarBirthdaysVisible {
		t.Errorf("Birthdays defaults = (enabled=%v, visible=%v), want (true, true)", prefs.CalendarBirthdaysEnabled, prefs.CalendarBirthdaysVisible)
	}
	if !prefs.CalendarTasksEnabled || !prefs.CalendarTasksVisible {
		t.Errorf("Tasks calendar defaults = (enabled=%v, visible=%v), want (true, true)", prefs.CalendarTasksEnabled, prefs.CalendarTasksVisible)
	}
	if prefs.TasksAutoArchive != "2w" {
		t.Errorf("TasksAutoArchive = %q, want 2w", prefs.TasksAutoArchive)
	}
	if prefs.TasksDefaultTimedReminder != "at_time" {
		t.Errorf("TasksDefaultTimedReminder = %q, want at_time", prefs.TasksDefaultTimedReminder)
	}
	if prefs.TasksDefaultDateReminder != "none" {
		t.Errorf("TasksDefaultDateReminder = %q, want none", prefs.TasksDefaultDateReminder)
	}
	if prefs.TasksDateReminderTime != "09:00" {
		t.Errorf("TasksDateReminderTime = %q, want 09:00", prefs.TasksDateReminderTime)
	}
	if !prefs.TasksFloatShown {
		t.Errorf("TasksFloatShown = false, want true")
	}
	if prefs.TasksFloatSource != "today" {
		t.Errorf("TasksFloatSource = %q, want today", prefs.TasksFloatSource)
	}
	if prefs.TasksDesktopNotifications {
		t.Errorf("TasksDesktopNotifications = true, want false")
	}
	if prefs.TasksBadgeMode != "count" {
		t.Errorf("TasksBadgeMode = %q, want count", prefs.TasksBadgeMode)
	}
}

func TestLegacyBirthdaysHiddenMigrationOnReadAndSave(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	env := newPrefTestEnv(t)
	alice := env.createWorkspace(t, "alice-hidden")
	bob := env.createWorkspace(t, "bob-shown")
	carol := env.createWorkspace(t, "carol-explicit")

	// Legacy JSON with calendar_birthdays_hidden: true and no new fields.
	env.saveRawPreferences(t, alice.WorkspaceID, `{"theme":"cobalt","calendar_birthdays_hidden":true}`, 3)

	// Read migrates calendar_birthdays_hidden: true -> enabled: true, visible: false without writing to DB.
	got, err := env.svc.Preferences(ctx, alice.WorkspaceID)
	if err != nil {
		t.Fatalf("Preferences(alice): %v", err)
	}
	if got.Theme != "cobalt" {
		t.Errorf("Theme = %q, want cobalt", got.Theme)
	}
	if !got.CalendarBirthdaysEnabled || got.CalendarBirthdaysVisible {
		t.Errorf("alice Birthdays = (enabled=%v, visible=%v), want (true, false)", got.CalendarBirthdaysEnabled, got.CalendarBirthdaysVisible)
	}
	if !got.CalendarTasksEnabled || !got.CalendarTasksVisible {
		t.Errorf("alice Tasks calendar = (enabled=%v, visible=%v), want (true, true)", got.CalendarTasksEnabled, got.CalendarTasksVisible)
	}
	if got.TasksAutoArchive != "2w" || got.TasksFloatSource != "today" || !got.TasksFloatShown {
		t.Errorf("alice Tasks defaults lost on legacy read: %+v", got)
	}
	if got.ETag != preferenceETag(3) {
		t.Errorf("ETag = %q, want %q", got.ETag, preferenceETag(3))
	}

	// Confirm read did not mutate the database row.
	rawRow, err := env.store.Queries().GetPreferences(ctx, alice.WorkspaceID)
	if err != nil {
		t.Fatalf("GetPreferences(alice): %v", err)
	}
	if rawRow.Revision != 3 || !strings.Contains(rawRow.Document, "calendar_birthdays_hidden") {
		t.Fatalf("read mutated stored preferences row: rev=%d doc=%s", rawRow.Revision, rawRow.Document)
	}

	// Unrelated PATCH persists the migrated two-level fields and drops calendar_birthdays_hidden.
	mode := "dark"
	saved, err := env.svc.UpdatePreferences(ctx, alice, got.ETag, PreferencePatch{Mode: &mode}, nil)
	if err != nil {
		t.Fatalf("UpdatePreferences(alice): %v", err)
	}
	if !saved.CalendarBirthdaysEnabled || saved.CalendarBirthdaysVisible {
		t.Errorf("saved alice Birthdays = (enabled=%v, visible=%v), want (true, false)", saved.CalendarBirthdaysEnabled, saved.CalendarBirthdaysVisible)
	}
	savedRow, err := env.store.Queries().GetPreferences(ctx, alice.WorkspaceID)
	if err != nil {
		t.Fatalf("GetPreferences(alice after save): %v", err)
	}
	var doc map[string]any
	if err := json.Unmarshal([]byte(savedRow.Document), &doc); err != nil {
		t.Fatalf("unmarshal saved document: %v", err)
	}
	if _, hasLegacy := doc["calendar_birthdays_hidden"]; hasLegacy {
		t.Errorf("saved document still contains legacy calendar_birthdays_hidden: %s", savedRow.Document)
	}
	if doc["calendar_birthdays_enabled"] != true || doc["calendar_birthdays_visible"] != false {
		t.Errorf("saved document Birthdays fields = (%v, %v), want (true, false)", doc["calendar_birthdays_enabled"], doc["calendar_birthdays_visible"])
	}

	// Legacy JSON with calendar_birthdays_hidden: false keeps both enabled & visible true.
	env.saveRawPreferences(t, bob.WorkspaceID, `{"calendar_birthdays_hidden":false}`, 1)
	bobPrefs, err := env.svc.Preferences(ctx, bob.WorkspaceID)
	if err != nil {
		t.Fatalf("Preferences(bob): %v", err)
	}
	if !bobPrefs.CalendarBirthdaysEnabled || !bobPrefs.CalendarBirthdaysVisible {
		t.Errorf("bob Birthdays = (enabled=%v, visible=%v), want (true, true)", bobPrefs.CalendarBirthdaysEnabled, bobPrefs.CalendarBirthdaysVisible)
	}

	// Explicit calendar_birthdays_visible wins over stale calendar_birthdays_hidden if both appear.
	env.saveRawPreferences(t, carol.WorkspaceID, `{"calendar_birthdays_hidden":true,"calendar_birthdays_enabled":false,"calendar_birthdays_visible":true}`, 2)
	carolPrefs, err := env.svc.Preferences(ctx, carol.WorkspaceID)
	if err != nil {
		t.Fatalf("Preferences(carol): %v", err)
	}
	if carolPrefs.CalendarBirthdaysEnabled || !carolPrefs.CalendarBirthdaysVisible {
		t.Errorf("carol Birthdays = (enabled=%v, visible=%v), want (false, true)", carolPrefs.CalendarBirthdaysEnabled, carolPrefs.CalendarBirthdaysVisible)
	}
}

func TestTasksPreferencesValidationAndFloatSource(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	env := newPrefTestEnv(t)
	alice := env.createWorkspace(t, "alice-val")
	bob := env.createWorkspace(t, "bob-val")

	aliceCol := env.insertTaskColumn(t, alice.WorkspaceID, "To Do", "", "b")
	bobCol := env.insertTaskColumn(t, bob.WorkspaceID, "Bob Col", "", "b")

	strPtr := func(s string) *string { return &s }
	boolPtr := func(b bool) *bool { return &b }

	// Valid updates including falsy overrides persist cleanly.
	updated, err := env.svc.UpdatePreferences(ctx, alice, "", PreferencePatch{
		CalendarBirthdaysEnabled:  boolPtr(false),
		CalendarBirthdaysVisible:  boolPtr(false),
		CalendarTasksEnabled:      boolPtr(false),
		CalendarTasksVisible:      boolPtr(false),
		TasksAutoArchive:          strPtr("1m"),
		TasksDefaultTimedReminder: strPtr("15m"),
		TasksDefaultDateReminder:  strPtr("day_before"),
		TasksDateReminderTime:     strPtr("08:30"),
		TasksFloatShown:           boolPtr(false),
		TasksFloatSource:          strPtr(aliceCol),
		TasksDesktopNotifications: boolPtr(true),
		TasksBadgeMode:            strPtr("dot"),
	}, nil)
	if err != nil {
		t.Fatalf("UpdatePreferences valid patch: %v", err)
	}
	if updated.CalendarBirthdaysEnabled || updated.CalendarBirthdaysVisible ||
		updated.CalendarTasksEnabled || updated.CalendarTasksVisible ||
		updated.TasksAutoArchive != "1m" ||
		updated.TasksDefaultTimedReminder != "15m" ||
		updated.TasksDefaultDateReminder != "day_before" ||
		updated.TasksDateReminderTime != "08:30" ||
		updated.TasksFloatShown ||
		updated.TasksFloatSource != aliceCol ||
		!updated.TasksDesktopNotifications ||
		updated.TasksBadgeMode != "dot" {
		t.Fatalf("unexpected updated preferences: %+v", updated)
	}

	// Re-reading preserves false overrides (must not reset to true defaults).
	reloaded, err := env.svc.Preferences(ctx, alice.WorkspaceID)
	if err != nil {
		t.Fatalf("Preferences reload: %v", err)
	}
	if reloaded.CalendarBirthdaysEnabled || reloaded.CalendarBirthdaysVisible ||
		reloaded.CalendarTasksEnabled || reloaded.CalendarTasksVisible ||
		reloaded.TasksFloatShown {
		t.Fatalf("false overrides reverted to true on reload: %+v", reloaded)
	}

	// Deleting the Column saved as tasks_float_source falls back to "today" on read without bumping ETag.
	if _, err := env.store.Writer().ExecContext(ctx, `DELETE FROM task_columns WHERE workspace_id = ? AND id = ?`, alice.WorkspaceID, aliceCol); err != nil {
		t.Fatalf("delete alice column: %v", err)
	}
	afterDelete, err := env.svc.Preferences(ctx, alice.WorkspaceID)
	if err != nil {
		t.Fatalf("Preferences after column delete: %v", err)
	}
	if afterDelete.TasksFloatSource != "today" {
		t.Errorf("TasksFloatSource after column delete = %q, want today", afterDelete.TasksFloatSource)
	}
	if afterDelete.ETag != reloaded.ETag {
		t.Errorf("ETag changed on deleted-column fallback read: got %q, want %q", afterDelete.ETag, reloaded.ETag)
	}

	// Built-in float sources (today, upcoming, inbox) are accepted.
	for _, src := range []string{"today", "upcoming", "inbox"} {
		got, err := env.svc.UpdatePreferences(ctx, alice, "", PreferencePatch{TasksFloatSource: strPtr(src)}, nil)
		if err != nil {
			t.Fatalf("TasksFloatSource=%q failed: %v", src, err)
		}
		if got.TasksFloatSource != src {
			t.Errorf("TasksFloatSource = %q, want %q", got.TasksFloatSource, src)
		}
	}

	// Foreign Workspace Column ID and unknown col_ ID return ErrNotFound.
	for _, colID := range []string{bobCol, "col_nonexistent"} {
		if _, err := env.svc.UpdatePreferences(ctx, alice, "", PreferencePatch{TasksFloatSource: strPtr(colID)}, nil); !errors.Is(err, ErrNotFound) {
			t.Errorf("TasksFloatSource=%q err = %v, want ErrNotFound", colID, err)
		}
	}

	// Invalid enum / time / float source values return ErrValidation.
	invalidPatches := map[string]PreferencePatch{
		"bad auto archive":     {TasksAutoArchive: strPtr("3w")},
		"bad timed reminder":   {TasksDefaultTimedReminder: strPtr("10m")},
		"bad date reminder":    {TasksDefaultDateReminder: strPtr("at_time")},
		"short time":           {TasksDateReminderTime: strPtr("9:00")},
		"24:00 time":           {TasksDateReminderTime: strPtr("24:00")},
		"bad minute":           {TasksDateReminderTime: strPtr("09:60")},
		"space hour":           {TasksDateReminderTime: strPtr(" 9:00")},
		"empty time":           {TasksDateReminderTime: strPtr("")},
		"bad float source":     {TasksFloatSource: strPtr("archive")},
		"empty float source":   {TasksFloatSource: strPtr("")},
		"task id float source": {TasksFloatSource: strPtr(id.MustNew(id.PrefixTask))},
		"bad badge mode":       {TasksBadgeMode: strPtr("number")},
	}
	for name, patch := range invalidPatches {
		t.Run(name, func(t *testing.T) {
			if _, err := env.svc.UpdatePreferences(ctx, alice, "", patch, nil); !errors.Is(err, ErrValidation) {
				t.Errorf("%s: err = %v, want ErrValidation", name, err)
			}
		})
	}
}
