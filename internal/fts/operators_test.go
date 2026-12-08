package fts

import "testing"

func TestSplitOperator(t *testing.T) {
	for _, tc := range []struct {
		in, key, value string
		quoted, ok     bool
	}{
		{"from:samira", "from", "samira", false, true},
		{"FROM:Samira", "from", "Samira", false, true},
		{`folder:"Project notes"`, "folder", "Project notes", true, true},
		{`folder:"Project`, "folder", "Project", false, true},
		{"from:", "", "", false, false},
		{`from:""`, "", "", false, false},
		{":samira", "", "", false, false},
		{"samira", "", "", false, false},
	} {
		key, value, quoted, ok := SplitOperator(tc.in)
		if key != tc.key || value != tc.value || quoted != tc.quoted || ok != tc.ok {
			t.Errorf("SplitOperator(%q) = %q, %q, %v, %v; want %q, %q, %v, %v",
				tc.in, key, value, quoted, ok, tc.key, tc.value, tc.quoted, tc.ok)
		}
	}
}

func TestMatchColumns(t *testing.T) {
	ws := WorkspaceToken("ws_1")
	got := MatchColumns(ws,
		[]ColumnTerm{
			{Columns: "{sender}", Term: Term{Tokens: []string{"samira"}}},
			{Columns: "{subject body}", Term: Term{Tokens: []string{"trail", "map"}, Phrase: true}},
		},
		[]ColumnTerm{{Columns: "{recipients}", Term: Term{Tokens: []string{"lee"}}}},
	)
	want := `(ws_token : ` + ws + ` AND {sender} : "samira"* AND {subject body} : ("trail" + "map")) NOT ({recipients} : "lee")`
	if got != want {
		t.Fatalf("MatchColumns =\n%s\nwant\n%s", got, want)
	}
	if got := MatchColumns(ws, nil, nil); got != "ws_token : "+ws {
		t.Fatalf("MatchColumns with no terms = %q", got)
	}
	altGot := MatchColumns(ws,
		[]ColumnTerm{
			{
				Columns:      "{task_ref title}",
				Term:         Term{Tokens: []string{"T", "1"}},
				Alternatives: []Term{{Tokens: []string{"T", "01"}, Phrase: true}},
			},
		},
		nil,
	)
	altWant := `ws_token : ` + ws + ` AND ({task_ref title} : ("T" + "1"*) OR {task_ref title} : ("T" + "01"))`
	if altGot != altWant {
		t.Fatalf("MatchColumns with alternatives =\n%s\nwant\n%s", altGot, altWant)
	}
}
