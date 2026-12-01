package fakemail

import (
	"fmt"
	"net"
	"slices"
	"strings"
	"sync"

	"github.com/emersion/go-imap/v2"
	"github.com/emersion/go-imap/v2/imapclient"
)

// modseqTracker gives each message a CONDSTORE mod-sequence (RFC 7162). The
// in-memory server keeps none, so the tracker compares the mailbox with the
// last snapshot it took and gives every new or changed message, and every
// expunged UID, the next number. Changes made between two snapshots share
// one number, which is all a client can observe anyway.
type modseqTracker struct {
	mu      sync.Mutex
	counter uint64
	boxes   map[string]*boxState
}

type boxState struct {
	uidValidity uint32
	highest     uint64
	msgs        map[imap.UID]msgState
	vanished    map[imap.UID]uint64
}

type msgState struct {
	flags  string
	modseq uint64
}

// boxSnapshot is a read-only copy of one mailbox's mod-sequences.
type boxSnapshot struct {
	uidValidity uint32
	highest     uint64
	modseq      map[imap.UID]uint64
	vanished    map[imap.UID]uint64
}

func flagKey(flags []imap.Flag) string {
	parts := make([]string, 0, len(flags))
	for _, f := range flags {
		if strings.EqualFold(string(f), `\Recent`) {
			continue
		}
		parts = append(parts, strings.ToLower(string(f)))
	}
	slices.Sort(parts)
	return strings.Join(parts, " ")
}

type observedBox struct {
	uidValidity uint32
	flags       map[imap.UID][]imap.Flag
}

// observe records the current state of the named mailboxes and returns their
// snapshots. A nil names list observes every mailbox.
func (a *Account) observe(names ...string) (map[string]boxSnapshot, error) {
	// Hold the lock across the read so two connections cannot apply their
	// reads out of order.
	t := &a.modseq
	t.mu.Lock()
	defer t.mu.Unlock()
	seen, err := a.readMailboxes(names)
	if err != nil {
		return nil, err
	}
	if t.boxes == nil {
		t.boxes = make(map[string]*boxState)
	}
	if names == nil {
		for name := range t.boxes {
			if _, ok := seen[name]; !ok {
				delete(t.boxes, name)
			}
		}
	}
	out := make(map[string]boxSnapshot, len(seen))
	for name, ob := range seen {
		box := t.boxes[name]
		if box == nil || box.uidValidity != ob.uidValidity {
			box = &boxState{uidValidity: ob.uidValidity, msgs: map[imap.UID]msgState{}, vanished: map[imap.UID]uint64{}}
			t.boxes[name] = box
			if box.highest == 0 {
				t.counter++
				box.highest = t.counter
			}
		}
		var next uint64
		bump := func() uint64 {
			if next == 0 {
				t.counter++
				next = t.counter
				box.highest = next
			}
			return next
		}
		for uid, flags := range ob.flags {
			key := flagKey(flags)
			if cur, ok := box.msgs[uid]; !ok || cur.flags != key {
				box.msgs[uid] = msgState{flags: key, modseq: bump()}
			}
		}
		for uid := range box.msgs {
			if _, ok := ob.flags[uid]; !ok {
				delete(box.msgs, uid)
				if a.server.opts.qresync() {
					box.vanished[uid] = bump()
				} else {
					// A CONDSTORE-only server need not give an expunge a
					// new mod-sequence (RFC 7162 §3.2), and this one does
					// not, so clients cannot lean on it.
					box.vanished[uid] = box.highest
				}
			}
		}
		snap := boxSnapshot{
			uidValidity: box.uidValidity,
			highest:     box.highest,
			modseq:      make(map[imap.UID]uint64, len(box.msgs)),
			vanished:    make(map[imap.UID]uint64, len(box.vanished)),
		}
		for uid, m := range box.msgs {
			snap.modseq[uid] = m.modseq
		}
		for uid, m := range box.vanished {
			snap.vanished[uid] = m
		}
		out[name] = snap
	}
	return out, nil
}

// readMailboxes reads UIDVALIDITY and every message's flags straight from the
// in-memory server, bypassing the protocol layer that adds mod-sequences.
func (a *Account) readMailboxes(names []string) (map[string]observedBox, error) {
	client, err := a.innerClient()
	if err != nil {
		return nil, err
	}
	defer func() { _ = client.Close() }()
	if names == nil {
		list, err := client.List("", "*", nil).Collect()
		if err != nil {
			return nil, err
		}
		for _, l := range list {
			if !slices.Contains(l.Attrs, imap.MailboxAttrNoSelect) {
				names = append(names, l.Mailbox)
			}
		}
	}
	out := make(map[string]observedBox, len(names))
	for _, name := range names {
		sel, err := client.Select(name, &imap.SelectOptions{ReadOnly: true}).Wait()
		if err != nil {
			continue // Deleted or never existed: nothing to track.
		}
		ob := observedBox{uidValidity: sel.UIDValidity, flags: map[imap.UID][]imap.Flag{}}
		if sel.NumMessages > 0 {
			msgs, err := client.Fetch(allUIDs(), &imap.FetchOptions{UID: true, Flags: true}).Collect()
			if err != nil {
				return nil, fmt.Errorf("fakemail: read %s: %w", name, err)
			}
			for _, m := range msgs {
				ob.flags[m.UID] = m.Flags
			}
		}
		out[name] = ob
	}
	_ = client.Logout().Wait()
	return out, nil
}

// innerClient logs in to the in-memory server over a pipe, skipping the
// protocol layer and its TLS.
func (a *Account) innerClient() (*imapclient.Client, error) {
	conn, err := a.server.innerLn.dial(nil)
	if err != nil {
		return nil, err
	}
	client := imapclient.New(conn, nil)
	if err := client.Login(a.username, a.auth.memPassword).Wait(); err != nil {
		_ = client.Close()
		return nil, err
	}
	return client, nil
}

// pipeListener hands in-process pipe connections to the in-memory server.
type pipeListener struct {
	ch   chan net.Conn
	done chan struct{}
	once sync.Once
}

func newPipeListener() *pipeListener {
	return &pipeListener{ch: make(chan net.Conn), done: make(chan struct{})}
}

func (l *pipeListener) Accept() (net.Conn, error) {
	select {
	case c := <-l.ch:
		return c, nil
	case <-l.done:
		return nil, net.ErrClosed
	}
}

func (l *pipeListener) Close() error {
	l.once.Do(func() { close(l.done) })
	return nil
}

func (l *pipeListener) Addr() net.Addr { return pipeAddr{} }

// dial connects to the in-memory server. register, when set, sees the
// server's end of the pipe before the server does.
func (l *pipeListener) dial(register func(net.Conn)) (net.Conn, error) {
	client, server := net.Pipe()
	if register != nil {
		register(server)
	}
	select {
	case l.ch <- server:
		return client, nil
	case <-l.done:
		_ = client.Close()
		_ = server.Close()
		return nil, net.ErrClosed
	}
}

type pipeAddr struct{}

func (pipeAddr) Network() string { return "pipe" }
func (pipeAddr) String() string  { return "fakemail-inner" }

func allUIDs() imap.UIDSet {
	var set imap.UIDSet
	set.AddRange(1, 0)
	return set
}
