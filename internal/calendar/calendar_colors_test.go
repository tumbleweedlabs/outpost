package calendar_test

import (
	"net/http"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
	"github.com/tumbleweedlabs/outpost/internal/testutil/apiclient"
)

func TestCalendarCreateTakesUnusedPaletteColorHTTP(t *testing.T) {
	t.Parallel()
	f := newCalendarFixture(t)
	headers := apiclient.SameOriginHeaders(f.TI)
	create := func(body map[string]any) httpapi.CalendarResource {
		t.Helper()
		resp, raw := apiclient.DoJSON(t, f.TI, http.MethodPost, calendarsPath, body, f.AliceCookie, headers)
		apiclient.AssertStatus(t, resp, raw, 201, "")
		return apiclient.Decode[httpapi.CalendarResource](t, raw)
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
	resp, raw := apiclient.DoJSON(t, f.TI, http.MethodPost, calendarsPath, map[string]any{"name": "Bad", "color": "blue"}, f.AliceCookie, headers)
	apiclient.AssertStatus(t, resp, raw, 422, "")
}

func TestCalendarPaletteColorsForwardUpgradeHTTP(t *testing.T) {
	t.Parallel()
	previous := testutil.MigrationsBefore(t, "calendar_palette_colors")

	dir := t.TempDir()
	old := testutil.NewTestInstance(t, testutil.WithDataDir(dir), testutil.WithMigrationsFS(previous))
	user, cookie := apiclient.SetupAdmin(t, old, "calendar-colors@example.test", "colors", "long upgrade password")
	// Each row is id suffix, slug, colour (empty for the old default), CalDAV opacity, and the colour wanted after the upgrade.
	calendars := []struct{ id, slug, color, alpha, want string }{
		{"1", "personal", "", "", "#3b82f6"},
		{"2", "work", "", "", "#ea580c"},   // green is taken, so orange comes first
		{"3", "family", "", "", "#db2777"}, // then pink
		{"4", "garden", "#16a34a", "", "#16a34a"},
		{"5", "chosen", "#123456", "", "#123456"},
		{"6", "tinted", "", "90", "#3b82f6"}, // a CalDAV client set its opacity
	}
	for i := range calendars {
		cal := &calendars[i]
		cal.id = "cal_00000000-0000-7000-8000-00000000000" + cal.id
		color, alpha := cal.color, cal.alpha
		if color == "" {
			color = "#3b82f6"
		}
		if alpha == "" {
			alpha = "FF"
		}
		if _, err := old.DB.Writer().ExecContext(t.Context(),
			"INSERT INTO calendars (id, workspace_id, slug, name, color, dav_color_alpha) VALUES (?, ?, ?, ?, ?, ?)",
			cal.id, user.WorkspaceID, cal.slug, cal.slug, color, alpha); err != nil {
			t.Fatal(err)
		}
	}
	if err := old.Instance.Close(); err != nil {
		t.Fatal(err)
	}

	live := testutil.NewTestInstance(t, testutil.WithDataDir(dir))
	for _, cal := range calendars {
		resp, body := apiclient.DoJSON(t, live, http.MethodGet, calendarsPath+"/"+cal.id, nil, cookie, nil)
		apiclient.AssertStatus(t, resp, body, 200, "")
		got := apiclient.Decode[httpapi.CalendarResource](t, body)
		if got.Color != cal.want {
			t.Fatalf("%s colour after upgrade = %q, want %q", cal.slug, got.Color, cal.want)
		}
		var changes int
		if err := live.DB.Reader().QueryRowContext(t.Context(),
			"SELECT COUNT(*) FROM workspace_changes WHERE workspace_id = ? AND resource_type = 'calendar' AND resource_id = ? AND etag = ?",
			user.WorkspaceID, cal.id, got.ETag).Scan(&changes); err != nil {
			t.Fatal(err)
		}
		if recolored := cal.color == "" && cal.alpha == "" && cal.slug != "personal"; (changes == 1) != recolored {
			t.Fatalf("%s has %d change-feed rows for ETag %s, want one only when recoloured", cal.slug, changes, got.ETag)
		}
	}
}
