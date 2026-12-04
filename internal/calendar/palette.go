package calendar

import "strings"

// Palette is the set of colours new Calendars take, in order. The first is
// the blue every Calendar used before the palette. The web app offers the
// same list (web/src/calendar/palette.ts), and migration
// 00074_calendar_palette_colors.sql recolours old Calendars with it.
var Palette = []string{
	"#3b82f6", // blue
	"#16a34a", // green
	"#ea580c", // orange
	"#db2777", // pink
	"#0d9488", // teal
	"#ca8a04", // amber
	"#dc2626", // red
	"#64748b", // slate
}

// NextColor returns the first palette colour missing from used, or cycles
// through the palette once every colour is taken.
func NextColor(used []string) string {
	taken := make(map[string]bool, len(used))
	for _, color := range used {
		taken[strings.ToLower(color)] = true
	}
	for _, color := range Palette {
		if !taken[color] {
			return color
		}
	}
	return Palette[len(used)%len(Palette)]
}
