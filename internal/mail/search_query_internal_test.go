package mail

import (
	"reflect"
	"testing"
	"time"
)

// A day whose midnight is skipped by a clock change starts at the first
// moment that is on that day, not in the last hour of the day before.
func TestParseSearchDateStartsOnTheNamedDay(t *testing.T) {
	t.Parallel()
	for _, tc := range []struct {
		zone, value, want string
	}{
		{"America/Sao_Paulo", "2018-11-04", "2018-11-04T01:00:00-02:00"},
		{"America/Sao_Paulo", "2018/11/03", "2018-11-03T00:00:00-03:00"},
		{"Pacific/Kiritimati", "2026-11-30", "2026-11-30T00:00:00+14:00"},
	} {
		loc, err := time.LoadLocation(tc.zone)
		if err != nil {
			t.Fatal(err)
		}
		got, ok := parseSearchDate(tc.value, loc)
		if !ok || got.Format(time.RFC3339) != tc.want {
			t.Errorf("parseSearchDate(%q, %s) = %s, %v; want %s", tc.value, tc.zone, got.Format(time.RFC3339), ok, tc.want)
		}
	}
}

func TestParseMailSearchHasAttachmentsAndInAccount(t *testing.T) {
	t.Parallel()

	t.Run("has:attachments matches has:attachment including negation", func(t *testing.T) {
		singular := parseMailSearch("has:attachment", time.UTC)
		plural := parseMailSearch("has:attachments", time.UTC)
		if !reflect.DeepEqual(singular, plural) {
			t.Fatalf("has:attachments parsed differently from has:attachment:\nplural:   %+v\nsingular: %+v", plural, singular)
		}
		negSingular := parseMailSearch("-has:attachment", time.UTC)
		negPlural := parseMailSearch("-has:attachments", time.UTC)
		if !reflect.DeepEqual(negSingular, negPlural) {
			t.Fatalf("-has:attachments parsed differently from -has:attachment:\nplural:   %+v\nsingular: %+v", negPlural, negSingular)
		}
	})

	t.Run("in:<account> reuses account: predicate and negation", func(t *testing.T) {
		for _, tc := range []struct {
			inQuery   string
			acctQuery string
		}{
			{"in:work", "account:work"},
			{`in:"Work Mail"`, `account:"Work Mail"`},
			{"in:alice@example.test", "account:alice@example.test"},
			{"-in:work", "-account:work"},
			{"in:work in:personal", "account:work account:personal"},
		} {
			gotIn := parseMailSearch(tc.inQuery, time.UTC)
			gotAcct := parseMailSearch(tc.acctQuery, time.UTC)
			if !reflect.DeepEqual(gotIn, gotAcct) {
				t.Fatalf("%q != %q:\nin:   %+v\nacct: %+v", tc.inQuery, tc.acctQuery, gotIn, gotAcct)
			}
			if gotIn.hasText() {
				t.Fatalf("%q unexpectedly added text terms: %+v", tc.inQuery, gotIn)
			}
		}
	})

	t.Run("folder roles and anywhere keep precedence over account matching", func(t *testing.T) {
		for _, role := range []string{"inbox", "sent", "drafts", "draft", "archive", "trash", "bin", "spam", "junk", "snoozed"} {
			q := parseMailSearch("in:"+role, time.UTC)
			if len(q.folders) != 1 || len(q.accounts) != 0 {
				t.Fatalf("in:%s -> folders=%d accounts=%d, want 1 folder and 0 accounts", role, len(q.folders), len(q.accounts))
			}
		}
		anywhere := parseMailSearch("in:anywhere", time.UTC)
		if !anywhere.anywhere || len(anywhere.accounts) != 0 || len(anywhere.folders) != 0 {
			t.Fatalf("in:anywhere = %+v, want anywhere=true with no account/folder predicates", anywhere)
		}
		// Negated -in:anywhere stays rejected as an operator (falls back to text).
		negAnywhere := parseMailSearch("-in:anywhere", time.UTC)
		if negAnywhere.anywhere || len(negAnywhere.accounts) != 0 || len(negAnywhere.where) != 0 || !negAnywhere.hasText() {
			t.Fatalf("-in:anywhere = %+v, want text fallback without account predicate", negAnywhere)
		}
	})

	t.Run("in:mail and in:email act as redundant Mail scope instead of account filter", func(t *testing.T) {
		want := parseMailSearch("invoice", time.UTC)
		for _, raw := range []string{"invoice in:mail", "invoice in:email", "in:mail invoice"} {
			got := parseMailSearch(raw, time.UTC)
			if !reflect.DeepEqual(got, want) {
				t.Fatalf("%q = %+v, want %+v", raw, got, want)
			}
		}
	})
}
