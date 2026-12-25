package fakemail

import (
	"bytes"
	"errors"
	"fmt"
	"math/rand/v2"
	"slices"
	"strings"
	"time"

	"github.com/emersion/go-imap/v2"
)

// BulkSeedOptions configures fast deterministic message generation on an Account.
type BulkSeedOptions struct {
	// Count is the total number of messages to deliver. Zero is a no-op.
	Count int
	// Mailbox delivers every message into one mailbox when non-empty (creating
	// it if it does not yet exist). When empty, messages are distributed across
	// INBOX, Archive, Sent, Projects, and Trash.
	Mailbox string
	// Seed initializes the deterministic PRNG. Zero defaults to 1.
	Seed int64
	// Now anchors generated message dates. Zero defaults to time.Now().UTC().
	Now time.Time
	// SpanDays spreads message timestamps backwards from Now across this many
	// days. Non-positive values default to 365.
	SpanDays int
}

// BulkSeedResult summarizes what Account.BulkSeed delivered.
type BulkSeedResult struct {
	Count     int            `json:"count"`
	Threads   int            `json:"threads"`
	Mailboxes map[string]int `json:"mailboxes"`
}

// BulkSeedSender identifies one deterministic sender used by Account.BulkSeed.
type BulkSeedSender struct {
	FirstName string
	LastName  string
	Email     string
}

// Name returns the sender's display name.
func (s BulkSeedSender) Name() string {
	return s.FirstName + " " + s.LastName
}

var bulkSeedSenders = []BulkSeedSender{
	{"Maya", "Patel", "maya.patel@northstar.example.test"},
	{"Liam", "O'Connor", "liam.oconnor@harborworks.example.test"},
	{"Elena", "Rostova", "elena.rostova@cedarlabs.example.test"},
	{"Marcus", "Chen", "marcus.chen@riverbend.example.test"},
	{"Sofia", "Alvarez", "sofia.alvarez@kestrel.example.test"},
	{"Noah", "Brooks", "noah.brooks@pinecrest.example.test"},
	{"Hana", "Takahashi", "hana.takahashi@solstice.example.test"},
	{"David", "Kim", "david.kim@meridian.example.test"},
	{"Clara", "Lindqvist", "clara.lindqvist@fjord.example.test"},
	{"Omar", "Hassan", "omar.hassan@atlasops.example.test"},
	{"Priya", "Nair", "priya.nair@verve.example.test"},
	{"Lucas", "Weber", "lucas.weber@alpen.example.test"},
	{"Amara", "Okafor", "amara.okafor@beacon.example.test"},
	{"Julian", "Scott", "julian.scott@cobalt.example.test"},
	{"Nadia", "Benali", "nadia.benali@horizon.example.test"},
	{"Owen", "Murphy", "owen.murphy@summit.example.test"},
}

// BulkSeedSenders returns a copy of the deterministic senders used by BulkSeed
// so Contact and Mail VIP seeders stay in sync with generated mail.
func BulkSeedSenders() []BulkSeedSender {
	return slices.Clone(bulkSeedSenders)
}

var bulkSeedProjects = []string{
	"Apollo", "Beacon", "Cascade", "Delta", "Evergreen",
	"Frontier", "Granite", "Harbor", "Keystone", "Lantern",
	"Meridian", "Northstar", "Orchard", "Pinnacle", "Redwood",
}

var bulkSeedTopics = []string{
	"Quarterly roadmap review",
	"Deployment checklist and rollback plan",
	"Invoice reconciliation",
	"Architecture notes for storage sync",
	"Customer onboarding feedback",
	"Weekly engineering standup notes",
	"Security audit follow-up",
	"Backup verification schedule",
	"Release candidate readiness",
	"Design critique and layout adjustments",
	"Budget forecast and vendor renewals",
	"Database indexing latency report",
	"Offsite travel itinerary",
	"Documentation polish pass",
	"Support queue triage summary",
}

var bulkSeedParagraphs = []string{
	"Following up on the latest milestone tracker. Please review the updated timeline before Friday so we can lock scope for the release window.",
	"We ran the verification pass on the staging cluster and recorded baseline latency numbers. Everything stayed comfortably inside budget with zero lock errors.",
	"Attached notes cover the migration order, retention policy defaults, and the checklist items we still need signed off by operations.",
	"Let me know if any of the action items should move to next sprint. I will summarize the final decisions in our shared workspace notes.",
	"Quick status check from the morning sync: bandwidth usage leveled off after caching landed, and search indexing caught up across all folders.",
	"Thanks for sending the revised invoice breakdown. Finance confirmed the cost center codes and queued payment for the next billing cycle.",
}

// BulkSeed generates and delivers opts.Count deterministic, threaded RFC 5322
// messages directly into the account's in-memory mailboxes without protocol
// overhead.
func (a *Account) BulkSeed(opts BulkSeedOptions) (BulkSeedResult, error) {
	if opts.Count < 0 {
		return BulkSeedResult{}, errors.New("fakemail: bulk seed count must be non-negative")
	}
	res := BulkSeedResult{
		Mailboxes: make(map[string]int),
	}
	if opts.Count == 0 {
		return res, nil
	}

	seed := opts.Seed
	if seed == 0 {
		seed = 1
	}
	now := opts.Now.UTC()
	if now.IsZero() {
		now = time.Now().UTC()
	}
	spanDays := opts.SpanDays
	if spanDays <= 0 {
		spanDays = 365
	}
	span := time.Duration(spanDays) * 24 * time.Hour

	if err := a.ensureBulkSeedMailboxes(opts.Mailbox); err != nil {
		return BulkSeedResult{}, err
	}

	rng := rand.New(rand.NewPCG(uint64(seed), uint64(seed)^0x9e3779b97f4a7c15))
	batchID := a.bulkSeedBatch.Add(1)

	var buf bytes.Buffer
	buf.Grow(1024)

	delivered := 0
	threadIdx := 0
	for delivered < opts.Count {
		threadIdx++
		remaining := opts.Count - delivered
		// Assign deterministic built-in Mail View categories to a subset of
		// incoming threads so Outpost's real mail classifier populates
		// Notifications, Newsletters, Purchases, and Invites during sync.
		viewKind := ""
		switch threadIdx % 20 {
		case 2, 12:
			viewKind = "notifications"
		case 3, 13:
			viewKind = "newsletters"
		case 4:
			viewKind = "purchases"
		case 5:
			viewKind = "invites"
		}

		// Automated notifications, newsletters, receipts, and invites are
		// single-message incoming threads; regular human threads span 1..4 messages.
		threadLen := 1 + rng.IntN(4) // 1..4 messages per conversation (avg 2.5)
		if viewKind != "" {
			threadLen = 1
		}
		if threadLen > remaining {
			threadLen = remaining
		}

		project := bulkSeedProjects[rng.IntN(len(bulkSeedProjects))]
		topic := bulkSeedTopics[rng.IntN(len(bulkSeedTopics))]
		baseSubject := fmt.Sprintf("[%s] %s #%d", project, topic, threadIdx)
		if viewKind == "purchases" {
			baseSubject = fmt.Sprintf("[%s] Order receipt and invoice #%d", project, threadIdx)
		} else if viewKind == "invites" {
			baseSubject = fmt.Sprintf("[%s] Calendar invite: %s #%d", project, topic, threadIdx)
		}
		peer := bulkSeedSenders[rng.IntN(len(bulkSeedSenders))]
		var ccPeer string
		if viewKind == "" && rng.IntN(4) == 0 {
			other := bulkSeedSenders[rng.IntN(len(bulkSeedSenders))]
			if other.Email != peer.Email {
				ccPeer = fmt.Sprintf("%s <%s>", other.Name(), other.Email)
			}
		}

		// Pick the primary mailbox for received messages in this thread.
		// Guarantee the first five threads (one regular/VIP plus one of each
		// built-in Mail View) land in INBOX so small seeds exercise every view.
		threadBox := opts.Mailbox
		if threadBox == "" {
			if threadIdx <= 5 {
				threadBox = "INBOX"
			} else {
				threadBox = pickThreadMailbox(rng)
			}
		}

		// Anchor thread start within [now-span, now-2h] so replies fit before now.
		maxOffsetSec := int64(span / time.Second)
		if maxOffsetSec < 7200 {
			maxOffsetSec = 7200
		}
		startOffset := time.Duration(rng.Int64N(maxOffsetSec)) * time.Second
		msgTime := now.Add(-startOffset)
		if maxStart := now.Add(-time.Duration(threadLen) * 30 * time.Minute); msgTime.After(maxStart) {
			msgTime = maxStart
		}

		var refs []string
		for pos := 0; pos < threadLen; pos++ {
			delivered++
			if pos > 0 {
				msgTime = msgTime.Add(time.Duration(15+rng.IntN(165)) * time.Minute)
				if msgTime.After(now) {
					msgTime = now
				}
			}

			msgID := fmt.Sprintf("<seed-%d-%d-%d@mail.example.test>", seed, batchID, delivered)
			subject := baseSubject
			if pos > 0 {
				subject = "Re: " + baseSubject
			}

			// Decide whether this message in the thread is outgoing (Sent) or incoming.
			mailbox := threadBox
			outgoing := false
			if opts.Mailbox == "" {
				if threadBox == "Sent" {
					outgoing = true
				} else if pos%2 == 1 && (threadBox == "INBOX" || threadBox == "Archive") && rng.IntN(10) < 6 {
					mailbox = "Sent"
					outgoing = true
				}
			}

			var fromHeader, toHeader string
			if outgoing {
				fromHeader = a.username
				toHeader = fmt.Sprintf("%s <%s>", peer.Name(), peer.Email)
			} else {
				switch viewKind {
				case "notifications":
					fromHeader = "Northstar Notifications <notifications@northstar.example.test>"
				case "purchases":
					fromHeader = "Northstar Billing <billing@northstar.example.test>"
				default:
					fromHeader = fmt.Sprintf("%s <%s>", peer.Name(), peer.Email)
				}
				toHeader = a.username
			}

			var flags []imap.Flag
			if outgoing || rng.IntN(100) < 85 {
				flags = append(flags, imap.FlagSeen)
			}
			if rng.IntN(100) < 4 {
				flags = append(flags, imap.FlagFlagged)
			}
			if pos < threadLen-1 && !outgoing {
				flags = append(flags, imap.FlagAnswered)
			}

			p1 := bulkSeedParagraphs[rng.IntN(len(bulkSeedParagraphs))]
			p2 := bulkSeedParagraphs[rng.IntN(len(bulkSeedParagraphs))]

			buf.Reset()
			fmt.Fprintf(&buf, "From: %s\r\n", fromHeader)
			fmt.Fprintf(&buf, "To: %s\r\n", toHeader)
			if ccPeer != "" {
				fmt.Fprintf(&buf, "Cc: %s\r\n", ccPeer)
			}
			fmt.Fprintf(&buf, "Subject: %s\r\n", subject)
			fmt.Fprintf(&buf, "Date: %s\r\n", msgTime.UTC().Format(time.RFC1123Z))
			fmt.Fprintf(&buf, "Message-ID: %s\r\n", msgID)
			if len(refs) > 0 {
				fmt.Fprintf(&buf, "In-Reply-To: %s\r\n", refs[len(refs)-1])
				fmt.Fprintf(&buf, "References: %s\r\n", strings.Join(refs, " "))
			}
			if !outgoing {
				switch viewKind {
				case "notifications":
					buf.WriteString("Auto-Submitted: auto-generated\r\n")
				case "newsletters":
					buf.WriteString("List-Id: Weekly Digest <digest.northstar.example.test>\r\n")
					buf.WriteString("List-Unsubscribe: <mailto:unsubscribe@northstar.example.test>\r\n")
				}
			}
			buf.WriteString("MIME-Version: 1.0\r\n")
			if !outgoing && viewKind == "invites" {
				boundary := fmt.Sprintf("outpost-seed-invite-%d-%d", seed, delivered)
				fmt.Fprintf(&buf, "Content-Type: multipart/mixed; boundary=%q\r\n", boundary)
				buf.WriteString("\r\n")
				fmt.Fprintf(&buf, "--%s\r\n", boundary)
				buf.WriteString("Content-Type: text/plain; charset=utf-8\r\n\r\n")
				fmt.Fprintf(&buf, "Reference: ref-mail-%05d (%s)\r\n\r\n%s\r\n\r\n%s\r\n", delivered, project, p1, p2)
				fmt.Fprintf(&buf, "--%s\r\n", boundary)
				buf.WriteString("Content-Type: text/calendar; method=REQUEST; charset=utf-8\r\n\r\n")
				inviteStart := msgTime.UTC().Add(24 * time.Hour)
				inviteEnd := inviteStart.Add(30 * time.Minute)
				fmt.Fprintf(&buf, "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Outpost//Seed//EN\r\nMETHOD:REQUEST\r\nBEGIN:VEVENT\r\nUID:seed-invite-%d-%d@mail.example.test\r\nDTSTAMP:%s\r\nDTSTART:%s\r\nDTEND:%s\r\nSUMMARY:%s\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n",
					seed, delivered,
					msgTime.UTC().Format("20060102T150405Z"),
					inviteStart.Format("20060102T150405Z"),
					inviteEnd.Format("20060102T150405Z"),
					subject,
				)
				fmt.Fprintf(&buf, "--%s--\r\n", boundary)
			} else {
				buf.WriteString("Content-Type: text/plain; charset=utf-8\r\n")
				buf.WriteString("\r\n")
				if !outgoing && viewKind == "purchases" {
					fmt.Fprintf(&buf, "Reference: ref-mail-%05d (%s)\r\nOrder Total: $%d.00\r\n\r\n%s\r\n\r\n%s\r\n",
						delivered, project, 49+(threadIdx%200), p1, p2)
				} else {
					fmt.Fprintf(&buf, "Reference: ref-mail-%05d (%s)\r\n\r\n%s\r\n\r\n%s\r\n", delivered, project, p1, p2)
				}
			}

			var deliverOpts []DeliverOption
			if len(flags) > 0 {
				deliverOpts = append(deliverOpts, WithFlags(flags...))
			}
			deliverOpts = append(deliverOpts, WithInternalDate(msgTime))

			if _, err := a.Deliver(mailbox, buf.Bytes(), deliverOpts...); err != nil {
				return BulkSeedResult{}, fmt.Errorf("fakemail: bulk seed deliver #%d to %q: %w", delivered, mailbox, err)
			}
			res.Mailboxes[mailbox]++
			refs = append(refs, msgID)
		}
		res.Threads++
	}
	res.Count = delivered
	return res, nil
}

func (a *Account) ensureBulkSeedMailboxes(target string) error {
	existing, err := a.MailboxNames()
	if err != nil {
		return fmt.Errorf("fakemail: list mailboxes: %w", err)
	}
	has := func(name string) bool {
		return slices.ContainsFunc(existing, func(s string) bool {
			if strings.EqualFold(name, "INBOX") {
				return strings.EqualFold(s, "INBOX")
			}
			return s == name
		})
	}
	if target != "" {
		if !has(target) {
			return a.CreateMailbox(target)
		}
		return nil
	}
	for _, box := range []struct {
		name string
		attr []imap.MailboxAttr
	}{
		{"Sent", []imap.MailboxAttr{imap.MailboxAttrSent}},
		{"Drafts", []imap.MailboxAttr{imap.MailboxAttrDrafts}},
		{"Archive", []imap.MailboxAttr{imap.MailboxAttrArchive}},
		{"Trash", []imap.MailboxAttr{imap.MailboxAttrTrash}},
		{"Projects", nil},
	} {
		if has(box.name) {
			continue
		}
		if err := a.CreateMailbox(box.name, box.attr...); err != nil {
			return fmt.Errorf("fakemail: create mailbox %q: %w", box.name, err)
		}
	}
	return nil
}

func pickThreadMailbox(rng *rand.Rand) string {
	// Combined with outgoing replies routed to Sent, this yields roughly:
	// ~50% INBOX, ~20% Archive, ~15% Sent, ~10% Projects, ~5% Trash.
	n := rng.IntN(100)
	switch {
	case n < 58:
		return "INBOX"
	case n < 80:
		return "Archive"
	case n < 85:
		return "Sent"
	case n < 95:
		return "Projects"
	default:
		return "Trash"
	}
}
