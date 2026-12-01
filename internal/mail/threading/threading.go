// Package threading groups the messages of one Mail Account into conversations
// with the JWZ algorithm (https://www.jwz.org/doc/threading.html, also RFC 5256
// REFERENCES): each message is linked to its parent by its Message-ID,
// In-Reply-To and References headers.
//
// The package is pure: callers pass every message that may belong together and
// get back the groups. It never groups by subject (JWZ step 5), because a
// subject alone joins unrelated mail such as two different "Hello" messages.
//
// Messages that share a Message-ID, such as the copies Gmail keeps under each
// label or a sent reply that also arrives in the Inbox, share one node, so a
// conversation can count and show them once.
//
// Hostile headers cannot make the work blow up: References lists are capped,
// oversized IDs are dropped, links that would make a loop are refused, and the
// loop checks share a fixed step budget proportional to the input.
package threading

import (
	"sort"
	"strings"
)

// MaxReferences is how many References entries one message contributes: the
// first (the conversation's root) and the last MaxReferences-1 (its nearest
// ancestors). Longer lists come from very long threads or from abuse.
const MaxReferences = 50

// maxIDLength drops Message-IDs longer than an RFC 5322 header line.
const maxIDLength = 998

// Message is one stored copy of a message.
type Message struct {
	// ID is the caller's own identifier (a msg_ ID). It must be unique.
	ID         string
	MessageID  string
	InReplyTo  string
	References []string
}

// Thread is one conversation: the IDs of its messages in input order.
type Thread struct {
	MessageIDs []string
}

// Keys returns the normalized header IDs a message links through: its own
// Message-ID first (empty when it has none), then its capped References, or
// its In-Reply-To when References names no valid ID (RFC 5256 section 3).
// Callers store these to find which existing messages a new one can join.
func Keys(m Message) (own string, refs []string) {
	return Normalize(m.MessageID), referenceKeys(m)
}

// Normalize trims spaces and angle brackets from a Message-ID and returns ""
// for one that is empty or too long to be real.
func Normalize(raw string) string {
	s := strings.TrimSpace(raw)
	s = strings.TrimPrefix(s, "<")
	s = strings.TrimSuffix(s, ">")
	s = strings.TrimSpace(s)
	if s == "" || len(s) > maxIDLength || strings.ContainsAny(s, " \t\r\n<>") {
		return ""
	}
	return s
}

func referenceKeys(m Message) []string {
	own := Normalize(m.MessageID)
	seen := make(map[string]struct{}, len(m.References)+1)
	out := make([]string, 0, len(m.References)+1)
	add := func(raw string) {
		k := Normalize(raw)
		if k == "" || k == own {
			return
		}
		if _, dup := seen[k]; dup {
			return
		}
		seen[k] = struct{}{}
		out = append(out, k)
	}
	for _, r := range m.References {
		add(r)
	}
	if len(out) == 0 {
		// In-Reply-To counts only when References gives nothing: a message
		// whose two headers disagree must not join two unrelated conversations.
		add(m.InReplyTo)
	}
	if len(out) > MaxReferences {
		capped := make([]string, 0, MaxReferences)
		capped = append(capped, out[0])
		capped = append(capped, out[len(out)-(MaxReferences-1):]...)
		out = capped
	}
	return out
}

// container is one node of the tree. Its children form a doubly linked list,
// so a node leaves its parent in constant time however many siblings it has.
type container struct {
	messages   []int // indexes into the input, in input order
	parent     *container
	firstChild *container
	lastChild  *container
	prev, next *container // siblings
}

// Group threads msgs and returns the conversations ordered by the input index
// of each conversation's first message. Pass messages in a stable order (for
// example oldest first, then by ID) so the same input always gives the same
// trees.
func Group(msgs []Message) []Thread {
	t := &threader{
		byKey:  make(map[string]*container, len(msgs)*2),
		budget: 64*len(msgs) + 4096,
	}
	for i, m := range msgs {
		t.add(i, m)
	}

	// Every container that is not a root belongs to its root's conversation.
	var roots []*container
	for _, c := range t.all {
		if c.parent == nil {
			roots = append(roots, c)
		}
	}
	type rooted struct {
		first   int
		indexes []int
	}
	var groups []rooted
	for _, r := range roots {
		var idx []int
		stack := []*container{r}
		for len(stack) > 0 {
			c := stack[len(stack)-1]
			stack = stack[:len(stack)-1]
			idx = append(idx, c.messages...)
			for k := c.firstChild; k != nil; k = k.next {
				stack = append(stack, k)
			}
		}
		if len(idx) == 0 {
			continue // an empty container nobody's message hangs under (JWZ step 4)
		}
		sort.Ints(idx)
		groups = append(groups, rooted{first: idx[0], indexes: idx})
	}
	sort.Slice(groups, func(i, j int) bool { return groups[i].first < groups[j].first })
	threads := make([]Thread, 0, len(groups))
	for _, g := range groups {
		ids := make([]string, len(g.indexes))
		for i, ix := range g.indexes {
			ids[i] = msgs[ix].ID
		}
		threads = append(threads, Thread{MessageIDs: ids})
	}
	return threads
}

type threader struct {
	byKey  map[string]*container
	all    []*container
	budget int // loop-check steps left; when spent, risky links are refused
}

func (t *threader) container(key string) *container {
	if c, ok := t.byKey[key]; ok {
		return c
	}
	c := t.newContainer()
	t.byKey[key] = c
	return c
}

func (t *threader) newContainer() *container {
	c := &container{}
	t.all = append(t.all, c)
	return c
}

func (t *threader) add(i int, m Message) {
	// Step 1A: the message's own node. Copies that share a Message-ID share it.
	var self *container
	own := Normalize(m.MessageID)
	duplicate := false
	if own == "" {
		self = t.newContainer()
	} else {
		self = t.container(own)
		duplicate = len(self.messages) > 0
	}
	self.messages = append(self.messages, i)
	if duplicate {
		// The first copy already placed this node; another copy with other
		// headers must not move it.
		return
	}

	refs := referenceKeys(m)
	// Step 1B: link each reference to the next one, unless that one already has
	// a parent or the link would make a loop.
	for j := 0; j+1 < len(refs); j++ {
		parent := t.container(refs[j])
		child := t.container(refs[j+1])
		if child.parent == nil && !t.wouldLoop(parent, child) {
			link(parent, child)
		}
	}
	// Step 1C: the message's parent is its last reference. An existing parent
	// probably came from someone else's truncated References, so replace it.
	if len(refs) == 0 {
		if self.parent != nil {
			unlink(self)
		}
		return
	}
	parent := t.container(refs[len(refs)-1])
	if self.parent == parent {
		return
	}
	old := self.parent
	if old != nil {
		unlink(self)
	}
	if t.wouldLoop(parent, self) {
		if old != nil {
			link(old, self)
		}
		return
	}
	link(parent, self)
}

// wouldLoop reports whether making child a child of parent would make a loop,
// which happens when parent is child itself or inside child's subtree. It walks
// up from parent and through child's subtree in turns, one node per step, and
// stops when either ends, so a check costs the smaller of the two. Every step
// spends the shared budget; when it is spent the answer is true, which refuses
// the link instead of risking unbounded work on hostile input.
func (t *threader) wouldLoop(parent, child *container) bool {
	if parent == child {
		return true
	}
	up := parent.parent
	// down holds the next unvisited sibling at each depth of child's subtree.
	var down []*container
	if child.firstChild != nil {
		down = append(down, child.firstChild)
	}
	for {
		if up == nil || len(down) == 0 {
			// One side ended without meeting the other: either child is not
			// above parent, or parent is not below child.
			return false
		}
		if t.budget <= 0 {
			return true
		}
		t.budget--
		if up == child {
			return true
		}
		up = up.parent
		next := down[len(down)-1]
		down = down[:len(down)-1]
		if next == parent {
			return true
		}
		if next.next != nil {
			down = append(down, next.next)
		}
		if next.firstChild != nil {
			down = append(down, next.firstChild)
		}
	}
}

func link(parent, child *container) {
	child.parent = parent
	child.prev, child.next = parent.lastChild, nil
	if parent.lastChild != nil {
		parent.lastChild.next = child
	} else {
		parent.firstChild = child
	}
	parent.lastChild = child
}

func unlink(child *container) {
	p := child.parent
	if child.prev != nil {
		child.prev.next = child.next
	} else {
		p.firstChild = child.next
	}
	if child.next != nil {
		child.next.prev = child.prev
	} else {
		p.lastChild = child.prev
	}
	child.parent, child.prev, child.next = nil, nil, nil
}
