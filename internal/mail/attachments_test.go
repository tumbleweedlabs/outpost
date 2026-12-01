package mail

import (
	"strings"
	"testing"
)

func TestArchiveEntryNames(t *testing.T) {
	long := strings.Repeat("é", 150) + ".pdf"
	atts := []MailAttachmentMeta{
		{Filename: "report.pdf"},
		{Filename: "Report.PDF"},
		{Filename: "report.pdf"},
		{Filename: "../../etc/passwd"},
		{Filename: `C:\Users\me\evil:name?.bin`},
		{Filename: ""},
		{Filename: ".."},
		{Filename: " . "},
		{Filename: "CON.txt"},
		{Filename: "lpt1"},
		{Filename: "tab\there\x00.txt"},
		{Filename: "trailing. . "},
		{Filename: long},
		{Filename: long},
		{Filename: "noext"},
		{Filename: "noext"},
	}
	got := archiveEntryNames(atts)
	want := []string{
		"report.pdf",
		"Report (2).PDF",
		"report (3).pdf",
		"passwd",
		"evil_name_.bin",
		"attachment-6",
		"attachment-7",
		"attachment-8",
		"_CON.txt",
		"_lpt1",
		"tabhere.txt",
		"trailing",
	}
	for i, w := range want {
		if got[i] != w {
			t.Errorf("name %d (%q) = %q, want %q", i, atts[i].Filename, got[i], w)
		}
	}
	for _, i := range []int{12, 13} {
		if len(got[i]) > maxArchiveNameBytes || !strings.HasSuffix(got[i], ".pdf") || !strings.HasPrefix(got[i], "é") {
			t.Errorf("long name %d = %q (%d bytes), want at most %d bytes ending .pdf", i, got[i], len(got[i]), maxArchiveNameBytes)
		}
	}
	if got[12] == got[13] || !strings.HasSuffix(got[13], " (2).pdf") {
		t.Errorf("long duplicates = %q, %q, want the second numbered", got[12], got[13])
	}
	if got[14] != "noext" || got[15] != "noext (2)" {
		t.Errorf("no-extension duplicates = %q, %q", got[14], got[15])
	}
	seen := map[string]bool{}
	for _, name := range got {
		if strings.ContainsAny(name, `/\<>:"|?*`) || seen[strings.ToLower(name)] {
			t.Errorf("unsafe or repeated name %q", name)
		}
		seen[strings.ToLower(name)] = true
	}
}

// Names one file system would store as the same file get numbered, and
// many copies of one name stay fast.
func TestArchiveEntryNamesFoldUnicodeAndDevices(t *testing.T) {
	atts := []MailAttachmentMeta{
		{Filename: "Cafe\u0301.txt"}, // e + combining acute
		{Filename: "Café.txt"},       // precomposed é
		{Filename: "STRASSE.txt"},
		{Filename: "straße.txt"},
		{Filename: "COM¹.txt"},
		{Filename: "lpt³"},
		{Filename: "COM10.txt"},
	}
	got := archiveEntryNames(atts)
	want := []string{"Café.txt", "Café (2).txt", "STRASSE.txt", "straße (2).txt", "_COM¹.txt", "_lpt³", "COM10.txt"}
	for i, w := range want {
		if got[i] != w {
			t.Errorf("name %d (%q) = %q, want %q", i, atts[i].Filename, got[i], w)
		}
	}

	many := make([]MailAttachmentMeta, 20000)
	for i := range many {
		many[i].Filename = "scan.pdf"
	}
	names := archiveEntryNames(many)
	if names[0] != "scan.pdf" || names[1] != "scan (2).pdf" || names[len(names)-1] != "scan (20000).pdf" {
		t.Fatalf("names = %q ... %q", names[:2], names[len(names)-1])
	}
}

func TestArchiveName(t *testing.T) {
	for subject, want := range map[string]string{
		"Race kit":     "Race kit.zip",
		"":             "attachments.zip",
		"Re: a/b?":     "Re_ a_b_.zip",
		"   ":          "attachments.zip",
		"Fwd: invoice": "Fwd_ invoice.zip",
	} {
		if got := archiveName(subject); got != want {
			t.Errorf("archiveName(%q) = %q, want %q", subject, got, want)
		}
	}
}
