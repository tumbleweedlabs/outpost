package mail

import (
	"bytes"
	"strings"
	"testing"
	"time"
)

func TestReplaceMessageDate(t *testing.T) {
	t.Parallel()
	target := time.Date(2026, 12, 5, 17, 30, 0, 0, time.UTC)
	wantHeader := "Date: " + target.Format(time.RFC1123Z)

	t.Run("replaces single-line Date header without altering body", func(t *testing.T) {
		raw := []byte("From: alice@example.test\r\nDate: Mon, 01 Dec 2026 10:00:00 +0000\r\nSubject: Hi\r\n\r\nDate: keep body line\r\n")
		got := replaceMessageDate(raw, target)
		if !strings.Contains(string(got), "\r\n"+wantHeader+"\r\n") {
			t.Fatalf("missing updated Date header:\n%s", string(got))
		}
		if !strings.Contains(string(got), "\r\n\r\nDate: keep body line\r\n") {
			t.Fatalf("body Date line was modified:\n%s", string(got))
		}
	})

	t.Run("replaces folded Date header", func(t *testing.T) {
		raw := []byte("Date: Mon, 01 Dec 2026\r\n 10:00:00 +0000\r\nSubject: Folded\r\n\r\nHello\r\n")
		got := replaceMessageDate(raw, target)
		want := wantHeader + "\r\nSubject: Folded\r\n\r\nHello\r\n"
		if string(got) != want {
			t.Fatalf("got:\n%q\nwant:\n%q", string(got), want)
		}
	})

	t.Run("prepends Date header when missing", func(t *testing.T) {
		raw := []byte("From: alice@example.test\r\nSubject: No date\r\n\r\nHello\r\n")
		got := replaceMessageDate(raw, target)
		want := wantHeader + "\r\nFrom: alice@example.test\r\nSubject: No date\r\n\r\nHello\r\n"
		if !bytes.Equal(got, []byte(want)) {
			t.Fatalf("got:\n%q\nwant:\n%q", string(got), want)
		}
	})
}
