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

func TestMergePinnedFirst(t *testing.T) {
	row := func(id, pinnedAt, sortAt, thread string) sqlcgen.MailMessage {
		return sqlcgen.MailMessage{ID: id, PinnedAt: pinnedAt, ReceivedAt: sortAt, SortAt: sortAt, ThreadID: thread}
	}
	ids := func(rows []sqlcgen.MailMessage) []string {
		out := make([]string, len(rows))
		for i, r := range rows {
			out[i] = r.ID
		}
		return out
	}
	work := []sqlcgen.MailMessage{
		row("w-pin-new", "2026-12-01T12:00:00.000000Z", "2026-11-20T08:00:00.000000Z", "thr_w1"),
		row("w-pin-tie", "2026-12-01T10:00:00.000000Z", "2026-11-25T09:00:00.000000Z", "thr_w2"),
		row("w-unpinned", "", "2026-12-01T15:00:00.000000Z", "thr_w3"),
	}
	home := []sqlcgen.MailMessage{
		row("h-pin-mid", "2026-12-01T11:00:00.000000Z", "2026-11-10T08:00:00.000000Z", "thr_h1"),
		row("h-pin-tie", "2026-12-01T10:00:00.000000Z", "2026-11-26T09:00:00.000000Z", "thr_h2"),
		row("h-unpinned", "", "2026-12-01T14:00:00.000000Z", "thr_h3"),
	}
	want := []string{"w-pin-new", "h-pin-mid", "h-pin-tie", "w-pin-tie", "w-unpinned", "h-unpinned"}
	if got := ids(mergePinnedFirst(work, home, 10, false)); !slices.Equal(got, want) {
		t.Fatalf("mergePinnedFirst = %v, want %v", got, want)
	}
	if got := ids(mergePinnedFirst(home, work, 10, false)); !slices.Equal(got, want) {
		t.Fatalf("mergePinnedFirst swapped = %v, want %v", got, want)
	}
	if got := ids(mergePinnedFirst(work, home, 3, false)); !slices.Equal(got, want[:3]) {
		t.Fatalf("mergePinnedFirst limit=3 = %v, want %v", got, want[:3])
	}
}

func TestMergePinnedConversationHeads(t *testing.T) {
	head := func(id, pinnedAt, sortAt, thread string) conversationHead {
		return conversationHead{
			row:      sqlcgen.MailMessage{ID: id, ReceivedAt: sortAt, SortAt: sortAt, ThreadID: thread},
			pinnedAt: pinnedAt,
		}
	}
	ids := func(rows []conversationHead) []string {
		out := make([]string, len(rows))
		for i, r := range rows {
			out[i] = r.row.ID
		}
		return out
	}
	a := []conversationHead{
		head("m-a1", "2026-12-01T12:00:00.000000Z", "2026-11-20T08:00:00.000000Z", "thr_1"),
		head("m-a2", "", "2026-12-01T16:00:00.000000Z", "thr_2"),
	}
	b := []conversationHead{
		head("m-b1", "2026-12-01T13:00:00.000000Z", "2026-11-19T08:00:00.000000Z", "thr_3"),
		head("m-b-dup", "2026-12-01T11:00:00.000000Z", "2026-11-18T08:00:00.000000Z", "thr_1"),
		head("m-b2", "", "2026-12-01T15:00:00.000000Z", "thr_4"),
	}
	want := []string{"m-b1", "m-a1", "m-a2", "m-b2"}
	if got := ids(mergePinnedConversationHeads(a, b, 10)); !slices.Equal(got, want) {
		t.Fatalf("mergePinnedConversationHeads = %v, want %v", got, want)
	}
	if got := ids(mergePinnedConversationHeads(b, a, 10)); !slices.Equal(got, want) {
		t.Fatalf("mergePinnedConversationHeads swapped = %v, want %v", got, want)
	}
}
