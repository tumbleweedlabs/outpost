package httpapi

import "testing"

func TestCSVSafeCell(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name string
		in   string
		want string
	}{
		{name: "empty", in: "", want: ""},
		{name: "plain text", in: "mail.sync", want: "mail.sync"},
		{name: "whitespace only", in: "   ", want: "   "},
		{name: "leading spaces plain text", in: "  hello world", want: "  hello world"},
		{name: "leading equals", in: "=1+2", want: "'=1+2"},
		{name: "leading plus", in: "+cmd", want: "'+cmd"},
		{name: "leading minus", in: "-1+1", want: "'-1+1"},
		{name: "leading at", in: "@SUM(A1:A2)", want: "'@SUM(A1:A2)"},
		{name: "leading tab", in: "\tfoo", want: "'\tfoo"},
		{name: "leading carriage return", in: "\rfoo", want: "'\rfoo"},
		{name: "leading newline", in: "\n=1+1", want: "'\n=1+1"},
		{name: "leading spaces before equals", in: "  =1+1", want: "'  =1+1"},
		{name: "leading spaces before plus", in: " +SUM(A1:A2)", want: "' +SUM(A1:A2)"},
		{name: "leading spaces before minus", in: " -2+3", want: "' -2+3"},
		{name: "leading spaces before at", in: "  @HYPERLINK(\"http://x\")", want: "'  @HYPERLINK(\"http://x\")"},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			if got := csvSafeCell(tc.in); got != tc.want {
				t.Fatalf("csvSafeCell(%q) = %q, want %q", tc.in, got, tc.want)
			}
		})
	}
}
