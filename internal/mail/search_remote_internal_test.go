package mail

import (
	"errors"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/emersion/go-imap/v2"
)

func day(y int, m time.Month, d int) time.Time { return time.Date(y, m, d, 0, 0, 0, 0, time.UTC) }

// Each word, phrase and operator becomes its own IMAP search key holding the
// user's text as a value, never as command syntax.
func TestParseRemoteSearchTranslatesOperators(t *testing.T) {
	t.Parallel()
	from := func(v string) imap.SearchCriteriaHeaderField {
		return imap.SearchCriteriaHeaderField{Key: "From", Value: v}
	}
	toOrCc := func(v string) [2]imap.SearchCriteria {
		return [2]imap.SearchCriteria{
			{Header: []imap.SearchCriteriaHeaderField{{Key: "To", Value: v}}},
			{Header: []imap.SearchCriteriaHeaderField{{Key: "Cc", Value: v}}},
		}
	}
	for _, tc := range []struct {
		query string
		want  imap.SearchCriteria
	}{
		{"trail notes", imap.SearchCriteria{Text: []string{"trail", "notes"}}},
		{"trail-notes", imap.SearchCriteria{Text: []string{"trail", "notes"}}},
		{`"trail notes"`, imap.SearchCriteria{Text: []string{"trail notes"}}},
		{`say") OR ALL (`, imap.SearchCriteria{Text: []string{"say", "OR", "ALL"}}},
		{"-draft budget", imap.SearchCriteria{Text: []string{"budget"}, Not: []imap.SearchCriteria{{Text: []string{"draft"}}}}},
		{"from:samira@studio.example", imap.SearchCriteria{Header: []imap.SearchCriteriaHeaderField{from("samira@studio.example")}}},
		{`from:"Samira Haddad"`, imap.SearchCriteria{Header: []imap.SearchCriteriaHeaderField{from("Samira Haddad")}}},
		{"to:bob", imap.SearchCriteria{Or: [][2]imap.SearchCriteria{toOrCc("bob")}}},
		{"is:unread", imap.SearchCriteria{NotFlag: []imap.Flag{imap.FlagSeen}}},
		{"is:read", imap.SearchCriteria{Flag: []imap.Flag{imap.FlagSeen}}},
		{"-is:flagged", imap.SearchCriteria{Not: []imap.SearchCriteria{{Flag: []imap.Flag{imap.FlagFlagged}}}}},
		{"after:2026-01-10 before:2026-01-20", imap.SearchCriteria{Since: day(2026, 1, 9), Before: day(2026, 1, 21)}},
		{"-after:2026-01-10", imap.SearchCriteria{Before: day(2026, 1, 11)}},
		{"-before:2026-01-10", imap.SearchCriteria{Since: day(2026, 1, 9)}},
		{"maps has:attachment in:anywhere account:Work", imap.SearchCriteria{Text: []string{"maps"}}},
		{"is:sideways", imap.SearchCriteria{Text: []string{"is", "sideways"}}},
		{"café", imap.SearchCriteria{Text: []string{"café"}}},
	} {
		got, err := parseRemoteSearch(tc.query, time.UTC)
		if err != nil {
			t.Errorf("parseRemoteSearch(%q): %v", tc.query, err)
			continue
		}
		if !reflect.DeepEqual(got.criteria, tc.want) {
			t.Errorf("parseRemoteSearch(%q) = %+v, want %+v", tc.query, got.criteria, tc.want)
		}
	}
}

// Control characters never reach the server, even inside a phrase.
func TestParseRemoteSearchDropsControlCharacters(t *testing.T) {
	t.Parallel()
	got, err := parseRemoteSearch("\"trail\r\nA1 DELETE INBOX\x00\"", time.UTC)
	if err != nil {
		t.Fatal(err)
	}
	for _, s := range got.criteria.Text {
		if strings.ContainsAny(s, "\r\n\x00") {
			t.Fatalf("criteria text %q keeps a control character", s)
		}
	}
}

func TestParseRemoteSearchRejectsEmptyAndHugeQueries(t *testing.T) {
	t.Parallel()
	hyphenated := strings.TrimSuffix(strings.Repeat("word-", remoteSearchMaxTerms+1), "-")
	for _, q := range []string{"", "!!!", "has:attachment", "account:Work in:anywhere", strings.Repeat("word ", remoteSearchMaxTerms+1), hyphenated} {
		if _, err := parseRemoteSearch(q, time.UTC); !errors.Is(err, ErrInvalidSearch) {
			t.Errorf("parseRemoteSearch(%q) err = %v, want ErrInvalidSearch", q, err)
		}
	}
}
