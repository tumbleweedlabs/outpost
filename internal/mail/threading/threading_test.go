package threading

import (
	"encoding/json"
	"fmt"
	"os"
	"reflect"
	"strings"
	"testing"
)

type corpusCase struct {
	Name     string `json:"name"`
	Messages []struct {
		ID         string   `json:"id"`
		MessageID  string   `json:"message_id"`
		InReplyTo  string   `json:"in_reply_to"`
		References []string `json:"references"`
	} `json:"messages"`
	Threads [][]string `json:"threads"`
}

func TestGroupCorpus(t *testing.T) {
	raw, err := os.ReadFile("testdata/corpus.json")
	if err != nil {
		t.Fatal(err)
	}
	// LONG stands for a Message-ID longer than any real header line.
	raw = []byte(strings.ReplaceAll(string(raw), "LONG", strings.Repeat("x", 1000)+"@x"))
	var cases []corpusCase
	if err := json.Unmarshal(raw, &cases); err != nil {
		t.Fatal(err)
	}
	if len(cases) == 0 {
		t.Fatal("empty corpus")
	}
	for _, tc := range cases {
		t.Run(tc.Name, func(t *testing.T) {
			msgs := make([]Message, len(tc.Messages))
			for i, m := range tc.Messages {
				msgs[i] = Message{ID: m.ID, MessageID: m.MessageID, InReplyTo: m.InReplyTo, References: m.References}
			}
			got := ids(Group(msgs))
			if !reflect.DeepEqual(got, tc.Threads) {
				t.Fatalf("threads = %v, want %v", got, tc.Threads)
			}
			// The same input always gives the same answer.
			if again := ids(Group(msgs)); !reflect.DeepEqual(again, got) {
				t.Fatalf("second run = %v, first = %v", again, got)
			}
		})
	}
}

func TestKeys(t *testing.T) {
	own, refs := Keys(Message{
		MessageID:  " <me@x> ",
		InReplyTo:  "<b@x>",
		References: []string{"<a@x>", "<b@x>", "<me@x>", "<a@x>", ""},
	})
	if own != "me@x" {
		t.Fatalf("own = %q", own)
	}
	if want := []string{"a@x", "b@x"}; !reflect.DeepEqual(refs, want) {
		t.Fatalf("refs = %v, want %v", refs, want)
	}

	// In-Reply-To counts only when References names no valid ID.
	_, refs = Keys(Message{InReplyTo: "<c@x>", References: []string{"<a@x>", "<b@x>"}})
	if want := []string{"a@x", "b@x"}; !reflect.DeepEqual(refs, want) {
		t.Fatalf("refs = %v, want %v", refs, want)
	}
	_, refs = Keys(Message{InReplyTo: "<c@x>", References: []string{"not an id", ""}})
	if want := []string{"c@x"}; !reflect.DeepEqual(refs, want) {
		t.Fatalf("refs = %v, want %v", refs, want)
	}

	// A huge References list keeps its first entry and its newest ones.
	long := make([]string, 500)
	for i := range long {
		long[i] = fmt.Sprintf("<r%d@x>", i)
	}
	_, refs = Keys(Message{References: long})
	if len(refs) != MaxReferences || refs[0] != "r0@x" || refs[len(refs)-1] != "r499@x" || refs[1] != fmt.Sprintf("r%d@x", 500-(MaxReferences-1)) {
		t.Fatalf("capped refs = %d entries, first %q, second %q, last %q", len(refs), refs[0], refs[1], refs[len(refs)-1])
	}
}

// Hostile or huge inputs must finish with every message placed exactly once.
func TestGroupHostileInputs(t *testing.T) {
	const n = 20000
	cases := map[string]func(i int) Message{
		// Everyone claims the same missing parent.
		"one shared parent": func(i int) Message {
			return Message{ID: fmt.Sprint(i), MessageID: fmt.Sprintf("<%d@x>", i), References: []string{"<root@x>"}}
		},
		// A real long thread: each message names all its ancestors.
		"long chain": func(i int) Message {
			refs := make([]string, 0, i)
			for j := 0; j < i && j < 200; j++ {
				refs = append(refs, fmt.Sprintf("<%d@x>", i-1-j))
			}
			for l, r := 0, len(refs)-1; l < r; l, r = l+1, r-1 {
				refs[l], refs[r] = refs[r], refs[l]
			}
			return Message{ID: fmt.Sprint(i), MessageID: fmt.Sprintf("<%d@x>", i), References: refs}
		},
		// Each message lists the next ones first, so most links point backwards.
		"references to the future": func(i int) Message {
			refs := []string{fmt.Sprintf("<%d@x>", (i+3)%n), fmt.Sprintf("<%d@x>", (i+2)%n), fmt.Sprintf("<%d@x>", (i+1)%n)}
			return Message{ID: fmt.Sprint(i), MessageID: fmt.Sprintf("<%d@x>", i), References: refs}
		},
		// Half the messages hang placeholders under one parent; the other half
		// are those placeholders arriving with another parent, so each leaves
		// a parent with thousands of children.
		"many children leave one parent": func(i int) Message {
			if i < n/2 {
				return Message{ID: fmt.Sprint(i), MessageID: fmt.Sprintf("<h%d@x>", i), References: []string{"<p@x>", fmt.Sprintf("<c%d@x>", i)}}
			}
			return Message{ID: fmt.Sprint(i), MessageID: fmt.Sprintf("<c%d@x>", i-n/2), References: []string{"<q@x>"}}
		},
		// The same Message-ID on every message, each with other References.
		"one reused Message-ID": func(i int) Message {
			return Message{ID: fmt.Sprint(i), MessageID: "<same@x>", References: []string{fmt.Sprintf("<p%d@x>", i)}}
		},
	}
	for name, gen := range cases {
		t.Run(name, func(t *testing.T) {
			msgs := make([]Message, n)
			for i := range msgs {
				msgs[i] = gen(i)
			}
			threads := Group(msgs)
			seen := make(map[string]int, n)
			for _, th := range threads {
				for _, id := range th.MessageIDs {
					seen[id]++
				}
			}
			if len(seen) != n {
				t.Fatalf("placed %d of %d messages", len(seen), n)
			}
			for id, c := range seen {
				if c != 1 {
					t.Fatalf("message %s placed %d times", id, c)
				}
			}
			if name == "one shared parent" || name == "long chain" || name == "one reused Message-ID" {
				if len(threads) != 1 {
					t.Fatalf("got %d conversations, want 1", len(threads))
				}
			}
		})
	}
}

func ids(threads []Thread) [][]string {
	out := make([][]string, len(threads))
	for i, th := range threads {
		out[i] = th.MessageIDs
	}
	return out
}
