package app_test

import (
	"net/http"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

func TestCalendarCreateTakesUnusedPaletteColorHTTP(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	headers := sameOriginHeaders(f.ti)
	create := func(body map[string]any) httpapi.CalendarResource {
		t.Helper()
		resp, raw := doJSONReq(t, f.ti, http.MethodPost, calendarsPath, body, f.aliceCookie, headers)
		assertAccountStatus(t, resp, raw, 201, "")
		return decodeIsolation[httpapi.CalendarResource](t, raw)
	}

	seen := map[string]string{}
	for _, name := range []string{"Personal", "Work", "Family"} {
		cal := create(map[string]any{"name": name})
		if other, ok := seen[cal.Color]; ok {
			t.Fatalf("%s and %s both got %s", other, name, cal.Color)
		}
		seen[cal.Color] = name
	}
	if picked := create(map[string]any{"name": "Picked", "color": "#ABCDEF"}); picked.Color != "#abcdef" {
		t.Fatalf("explicit colour = %q, want #abcdef", picked.Color)
	}
	resp, raw := doJSONReq(t, f.ti, http.MethodPost, calendarsPath, map[string]any{"name": "Bad", "color": "blue"}, f.aliceCookie, headers)
	assertAccountStatus(t, resp, raw, 422, "")
}

func TestCalendarPaletteColorsForwardUpgradeHTTP(t *testing.T) {
	t.Parallel()
	previous := testutil.MigrationsBefore(t, "calendar_palette_colors")

	dir := t.TempDir()
	old := testutil.NewTestInstance(t, testutil.WithDataDir(dir), testutil.WithMigrationsFS(previous))
	user, cookie := setupAdminHTTP(t, old, "calendar-colors@example.test", "colors", "long upgrade password")
	calendars := []struct{ id, slug, color string }{
		{"cal_00000000-0000-7000-8000-000000000001", "personal", ""},
		{"cal_00000000-0000-7000-8000-000000000002", "work", ""},
		{"cal_00000000-0000-7000-8000-000000000003", "family", ""},
		{"cal_00000000-0000-7000-8000-000000000004", "chosen", "#123456"},
	}
	for _, cal := range calendars {
		query, args := "INSERT INTO calendars (id, workspace_id, slug, name) VALUES (?, ?, ?, ?)", []any{cal.id, user.WorkspaceID, cal.slug, cal.slug}
		if cal.color != "" {
			query, args = "INSERT INTO calendars (id, workspace_id, slug, name, color) VALUES (?, ?, ?, ?, ?)", append(args, cal.color)
		}
		if _, err := old.DB.Writer().ExecContext(t.Context(), query, args...); err != nil {
			t.Fatal(err)
		}
	}
	if err := old.Instance.Close(); err != nil {
		t.Fatal(err)
	}

	live := testutil.NewTestInstance(t, testutil.WithDataDir(dir))
	want := []string{"#3b82f6", "#16a34a", "#ea580c", "#123456"}
	for i, cal := range calendars {
		resp, body := doJSONReq(t, live, http.MethodGet, calendarsPath+"/"+cal.id, nil, cookie, nil)
		assertAccountStatus(t, resp, body, 200, "")
		if got := decodeIsolation[httpapi.CalendarResource](t, body).Color; got != want[i] {
			t.Fatalf("%s colour after upgrade = %q, want %q", cal.slug, got, want[i])
		}
	}
}
