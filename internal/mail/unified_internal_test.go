package mail

import (
	"slices"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
)

func TestMergeNewestFirst(t *testing.T) {
	row := func(id, at, thread string) sqlcgen.MailMessage {
		return sqlcgen.MailMessage{ID: id, ReceivedAt: at, SortAt: at, ThreadID: thread}
	}
	ids := func(rows []sqlcgen.MailMessage) []string {
		var out []string
		for _, r := range rows {
			out = append(out, r.ID)
		}
		return out
	}
	work := []sqlcgen.MailMessage{row("w3", "2026-11-30T10:00:00.000000Z", "thr_w"), row("w2", "2026-11-30T09:00:00.000000Z", "thr_x"), row("w1", "2026-11-30T08:00:00.000000Z", "thr_w")}
	// home's newest row has the same received_at as w3, so the ID breaks the tie.
	home := []sqlcgen.MailMessage{row("h2", "2026-11-30T10:00:00.000000Z", "thr_h"), row("h1", "2026-11-30T08:30:00.000000Z", "")}

	tests := []struct {
		name            string
		limit           int
		oneRowPerThread bool
		want            []string
	}{
		{"every row, newest first", 10, false, []string{"w3", "h2", "w2", "h1", "w1"}},
		{"stops at the limit", 3, false, []string{"w3", "h2", "w2"}},
		{"one row per conversation", 10, true, []string{"w3", "h2", "w2", "h1"}},
	}
	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got := ids(mergeNewestFirst(work, home, tt.limit, tt.oneRowPerThread))
			if !slices.Equal(got, tt.want) {
				t.Fatalf("mergeNewestFirst = %v, want %v", got, tt.want)
			}
			if got := ids(mergeNewestFirst(home, work, tt.limit, tt.oneRowPerThread)); !slices.Equal(got, tt.want) {
				t.Fatalf("mergeNewestFirst with lists swapped = %v, want %v", got, tt.want)
			}
		})
	}
}
