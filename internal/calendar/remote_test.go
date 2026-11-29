package calendar

import "testing"

func TestSameRemote(t *testing.T) {
	sent := "BEGIN:VCALENDAR\r\nPRODID:-//Outpost//EN\r\nBEGIN:VEVENT\r\nUID:a\r\nDTSTAMP:20260101T000000Z\r\n" +
		"SEQUENCE:1\r\nSUMMARY:Garden party with a long name\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"
	// The provider folded a line, used LF, and rewrote its stamps.
	stored := "BEGIN:VCALENDAR\nPRODID:-//Provider//EN\nBEGIN:VEVENT\nUID:a\nDTSTAMP:20260202T000000Z\n" +
		"LAST-MODIFIED:20260202T000000Z\nSEQUENCE:2\nSUMMARY:Garden party with\n  a long name\nEND:VEVENT\nEND:VCALENDAR\n"
	if !SameRemote(stored, sent) {
		t.Fatal("a stored copy with rewritten stamps does not match what was sent")
	}
	changed := "BEGIN:VCALENDAR\nBEGIN:VEVENT\nUID:a\nSUMMARY:Garden picnic\nEND:VEVENT\nEND:VCALENDAR\n"
	if SameRemote(changed, sent) {
		t.Fatal("a changed provider copy matches what was sent")
	}
}
