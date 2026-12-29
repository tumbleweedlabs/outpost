package calendar

import (
	"context"
	"errors"
	"fmt"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/emersion/go-ical"
)

// iMIP methods (RFC 6047) Outpost reads from mail.
const (
	MethodRequest        = "request"
	MethodCancel         = "cancel"
	MethodReply          = "reply"
	MethodCounter        = "counter"
	MethodDeclineCounter = "declinecounter"
)

const (
	// MaxInvitationBytes bounds the calendar part Outpost parses.
	MaxInvitationBytes = 512 << 10
	// maxInvitationEvents bounds the VEVENTs (a series and its exceptions).
	maxInvitationEvents = 200
	// maxInvitationAttendees bounds the attendees read from one event.
	maxInvitationAttendees = 1000
)

var (
	// ErrInvitation means the calendar part is not a usable iMIP message.
	ErrInvitation = errors.New("the calendar invitation could not be read")
	// ErrInvitationMethod means the part is iCalendar but not a REQUEST,
	// CANCEL, REPLY, COUNTER or DECLINECOUNTER, such as a published event or a
	// plain .ics file.
	ErrInvitationMethod = errors.New("the calendar part is not an invitation, update, cancellation, reply or counter-proposal")
)

// Party is an organizer or attendee of an invitation.
type Party struct {
	Name    string
	Address string
	// Status is the attendee's answer: accepted, tentative, declined,
	// needs_action, or "" for another PARTSTAT such as DELEGATED.
	Status string
}

// Invitation is one iMIP message: an invitation or update (REQUEST), a
// cancellation (CANCEL), an attendee's answer (REPLY), a counter-proposal
// (COUNTER), or a declined counter-proposal (DECLINECOUNTER).
type Invitation struct {
	Method   string
	UID      string
	Sequence int
	Stamp    time.Time
	// RecurrenceID is set when the message covers single occurrences of a
	// series rather than the series itself. It is the first occurrence's
	// original start, projected like Payload.Start.
	RecurrenceID string
	Organizer    Party
	Attendees    []Party
	// Comment is the optional COMMENT text on a COUNTER or DECLINECOUNTER
	// message.
	Comment string
	// Event shows the invitation: the series, or the first occurrence when
	// the message covers occurrences only. Instants are in UTC. For
	// DECLINECOUNTER without DTSTART/DTEND, Start and End are empty.
	Event Payload
	// Stored is the event as it is saved to a Calendar: the message without
	// METHOD. It is empty for occurrence-only CANCEL/REPLY messages and for
	// COUNTER/DECLINECOUNTER messages, which are never saved directly as events.
	Stored string

	cal *ical.Calendar
}

// ParseInvitation reads a text/calendar part sent by mail. It accepts one
// VCALENDAR whose METHOD is REQUEST, CANCEL, REPLY, COUNTER or DECLINECOUNTER,
// holding VEVENTs that share one UID and name an ORGANIZER, plus their
// VTIMEZONEs.
func ParseInvitation(data []byte) (Invitation, error) {
	if len(data) > MaxInvitationBytes || !utf8.Valid(data) {
		return Invitation{}, ErrInvitation
	}
	cal, err := decodeCalendar(string(data))
	if err != nil {
		return Invitation{}, ErrInvitation
	}
	method, _ := cal.Props.Text(ical.PropMethod)
	switch strings.ToUpper(strings.TrimSpace(method)) {
	case "REQUEST":
		return decodeInvitation(cal, MethodRequest)
	case "CANCEL":
		return decodeInvitation(cal, MethodCancel)
	case "REPLY":
		return decodeInvitation(cal, MethodReply)
	case "COUNTER":
		return decodeInvitation(cal, MethodCounter)
	case "DECLINECOUNTER":
		return decodeInvitation(cal, MethodDeclineCounter)
	default:
		return Invitation{}, ErrInvitationMethod
	}
}

// SavedInvitation reads an event saved from an invitation as if it were the
// organizer's latest REQUEST, so an answer given in Calendar can be built with
// BuildReply.
func SavedInvitation(raw string) (Invitation, error) {
	if len(raw) > MaxInvitationBytes {
		return Invitation{}, ErrInvitation
	}
	cal, err := decodeCalendar(raw)
	if err != nil {
		return Invitation{}, ErrInvitation
	}
	return decodeInvitation(cal, MethodRequest)
}

func decodeInvitation(cal *ical.Calendar, method string) (Invitation, error) {
	inv := Invitation{Method: method, cal: cal}
	var err error
	events := 0
	var master, first *ical.Component
	for _, child := range cal.Children {
		switch child.Name {
		case ical.CompEvent:
			events++
			if first == nil {
				first = child
			}
			if child.Props.Get(ical.PropRecurrenceID) == nil {
				if master != nil {
					return Invitation{}, ErrInvitation
				}
				master = child
			}
		case ical.CompTimezone:
		default:
			return Invitation{}, ErrInvitation
		}
	}
	if events == 0 || events > maxInvitationEvents {
		return Invitation{}, ErrInvitation
	}
	head := first
	if master != nil {
		head = master
	}
	inv.UID, err = head.Props.Text(ical.PropUID)
	if err != nil || inv.UID == "" {
		return Invitation{}, ErrInvitation
	}
	for _, event := range cal.Events() {
		if uid, err := event.Props.Text(ical.PropUID); err != nil || uid != inv.UID || len(event.Props.Values(ical.PropUID)) != 1 {
			return Invitation{}, ErrInvitation
		}
	}
	organizer := head.Props.Get(ical.PropOrganizer)
	if organizer == nil {
		return Invitation{}, ErrInvitation
	}
	address, ok := attendeeEmail(organizer.Value)
	if !ok {
		return Invitation{}, ErrInvitation
	}
	inv.Organizer = Party{Name: organizer.Params.Get(ical.ParamCommonName), Address: address}
	attendees := head.Props.Values(ical.PropAttendee)
	if len(attendees) > maxInvitationAttendees {
		return Invitation{}, ErrInvitation
	}
	for _, prop := range attendees {
		address, ok := attendeeEmail(prop.Value)
		if !ok {
			continue
		}
		inv.Attendees = append(inv.Attendees, Party{
			Name: prop.Params.Get(ical.ParamCommonName), Address: address,
			Status: participationName(prop.Params.Get(ical.ParamParticipationStatus)),
		})
	}
	inv.Sequence, inv.Stamp = componentVersion(head)
	inv.Comment = componentComment(head)

	stored, err := storedInvitation(cal)
	if err != nil {
		return Invitation{}, ErrInvitation
	}
	if master != nil {
		switch method {
		case MethodDeclineCounter:
			if master.Props.Get(ical.PropDateTimeStart) != nil {
				inv.Event, err = Inspect(stored)
			} else {
				inv.Event = declineCounterPayload(inv.UID, master)
			}
		case MethodCounter:
			inv.Event, err = Inspect(stored)
		default:
			inv.Stored = stored
			inv.Event, err = Inspect(stored)
		}
	} else {
		rid := first.Props.Get(ical.PropRecurrenceID)
		var zone string
		inv.RecurrenceID, zone, err = projectDateTime(rid)
		if err == nil && zone != "" {
			if wall, werr := recurrenceWall(rid); werr == nil {
				clocks := newOccurrenceClocks(cal, wall.AddDate(0, 0, 2))
				if oid, oerr := clocks.parse(rid); oerr == nil && oid.absolute {
					inv.RecurrenceID = oid.key()
				}
			}
		}
		if err == nil {
			switch {
			case method == MethodDeclineCounter && first.Props.Get(ical.PropDateTimeStart) == nil:
				inv.Event = declineCounterPayload(inv.UID, first)
			case method == MethodCounter && first.Props.Get(ical.PropDateTimeStart) == nil:
				err = ErrInvitation
			default:
				inv.Event, err = occurrenceDisplay(cal, first)
			}
		}
		if err == nil && method == MethodRequest {
			if _, inspectErr := Inspect(stored); inspectErr == nil {
				inv.Stored = stored
			}
		}
	}
	if err != nil {
		return Invitation{}, ErrInvitation
	}
	inv.Event.Start, inv.Event.End = utcInstant(inv.Event.Start), utcInstant(inv.Event.End)
	inv.RecurrenceID = utcInstant(inv.RecurrenceID)
	return inv, nil
}

func componentComment(event *ical.Component) string {
	var parts []string
	for _, prop := range event.Props.Values(ical.PropComment) {
		var text string
		if vals, err := prop.TextList(); err == nil && len(vals) > 0 {
			text = strings.Join(vals, ",")
		} else if t, err := prop.Text(); err == nil {
			text = t
		}
		if trimmed := strings.TrimSpace(text); trimmed != "" {
			parts = append(parts, trimmed)
		}
	}
	return strings.Join(parts, "\n")
}

func declineCounterPayload(uid string, event *ical.Component) Payload {
	summary, _ := event.Props.Text(ical.PropSummary)
	location, _ := event.Props.Text(ical.PropLocation)
	return Payload{
		UID:     uid,
		Summary: summary,
		Details: Details{
			Location:  location,
			Attendees: []string{},
		},
	}
}

// Attendee finds the attendee with this address.
func (inv Invitation) Attendee(address string) (Party, bool) {
	key := AttendeeKey(address)
	for _, party := range inv.Attendees {
		if AttendeeKey(party.Address) == key {
			return party, true
		}
	}
	return Party{}, false
}

// AttendeeForOccurrence finds the attendee with this address on the matching
// RECURRENCE-ID override first, falling back to the series master.
func (inv Invitation) AttendeeForOccurrence(address, recurrenceID string) (Party, bool) {
	if inv.cal != nil && strings.TrimSpace(recurrenceID) != "" {
		if comp := componentForOccurrence(inv.cal, recurrenceID); comp != nil {
			key := AttendeeKey(address)
			for _, prop := range comp.Props.Values(ical.PropAttendee) {
				email, ok := attendeeEmail(prop.Value)
				if !ok || AttendeeKey(email) != key {
					continue
				}
				return Party{
					Name:    prop.Params.Get(ical.ParamCommonName),
					Address: email,
					Status:  participationName(prop.Params.Get(ical.ParamParticipationStatus)),
				}, true
			}
		}
	}
	return inv.Attendee(address)
}

// OccurrenceSummary returns the SUMMARY on the matching RECURRENCE-ID override
// when present, or the series summary otherwise.
func (inv Invitation) OccurrenceSummary(recurrenceID string) string {
	if inv.cal != nil && strings.TrimSpace(recurrenceID) != "" {
		if comp := componentForOccurrence(inv.cal, recurrenceID); comp != nil {
			if summary, err := comp.Props.Text(ical.PropSummary); err == nil && summary != "" {
				return summary
			}
		}
	}
	return inv.Event.Summary
}

// IsOrganizer reports whether address is the invitation's organizer.
func (inv Invitation) IsOrganizer(address string) bool {
	return address != "" && AttendeeKey(address) == AttendeeKey(inv.Organizer.Address)
}

func (inv Invitation) multipleOccurrences() bool {
	return inv.RecurrenceID != "" && inv.cal != nil && len(inv.cal.Events()) > 1
}

func participationName(partstat string) string {
	if partstat == "" {
		return ParticipationNeedsAction
	}
	for name, value := range participationStatus {
		if strings.EqualFold(value, partstat) {
			return name
		}
	}
	return ""
}

// componentVersion reads SEQUENCE and DTSTAMP, which order the versions of
// an event (RFC 5546 section 2.1.5). A missing SEQUENCE is 0.
func componentVersion(event *ical.Component) (int, time.Time) {
	sequence := 0
	if prop := event.Props.Get(ical.PropSequence); prop != nil {
		if n, err := strconv.Atoi(strings.TrimSpace(prop.Value)); err == nil && n >= 0 {
			sequence = n
		}
	}
	var stamp time.Time
	if prop := event.Props.Get(ical.PropDateTimeStamp); prop != nil {
		stamp, _ = time.Parse("20060102T150405Z", prop.Value)
	}
	return sequence, stamp
}

// storedInvitation is the message as a calendar object: METHOD removed, as
// CalDAV and the Calendar store require. Any standalone RECURRENCE-ID event
// that omits DTSTART gets DTSTART copied from RECURRENCE-ID on a cloned
// component so cal is never mutated.
func storedInvitation(cal *ical.Calendar) (string, error) {
	copied := ical.NewCalendar()
	for name, props := range cal.Props {
		if name != ical.PropMethod {
			copied.Props[name] = props
		}
	}
	copied.Children = make([]*ical.Component, 0, len(cal.Children))
	for _, child := range cal.Children {
		if child.Name == ical.CompEvent && child.Props.Get(ical.PropDateTimeStart) == nil {
			if rid := child.Props.Get(ical.PropRecurrenceID); rid != nil {
				clone := ical.NewComponent(child.Name)
				for name, props := range child.Props {
					clone.Props[name] = props
				}
				clone.Children = child.Children
				start := *rid
				start.Name = ical.PropDateTimeStart
				clone.Props.Set(&start)
				copied.Children = append(copied.Children, clone)
				continue
			}
		}
		copied.Children = append(copied.Children, child)
	}
	return encodeCalendar(copied)
}

func encodeCalendar(cal *ical.Calendar) (string, error) {
	if cal.Props.Get(ical.PropVersion) == nil {
		cal.Props.SetText(ical.PropVersion, "2.0")
	}
	if cal.Props.Get(ical.PropProductID) == nil {
		cal.Props.SetText(ical.PropProductID, "-//Outpost//Calendar//EN")
	}
	var out strings.Builder
	if err := ical.NewEncoder(&out).Encode(cal); err != nil {
		return "", fmt.Errorf("encode calendar: %w", err)
	}
	return out.String(), nil
}

// occurrenceDisplay projects one occurrence as if it were a single event.
func occurrenceDisplay(cal *ical.Calendar, event *ical.Component) (Payload, error) {
	shown := ical.NewCalendar()
	for _, child := range cal.Children {
		if child.Name == ical.CompTimezone {
			shown.Children = append(shown.Children, child)
		}
	}
	single := ical.NewComponent(ical.CompEvent)
	for name, props := range event.Props {
		if name != ical.PropRecurrenceID {
			single.Props[name] = props
		}
	}
	if single.Props.Get(ical.PropDateTimeStart) == nil {
		start := *event.Props.Get(ical.PropRecurrenceID)
		start.Name = ical.PropDateTimeStart
		single.Props.Set(&start)
	}
	shown.Children = append(shown.Children, single)
	raw, err := encodeCalendar(shown)
	if err != nil {
		return Payload{}, err
	}
	return Inspect(raw)
}

// utcInstant writes an RFC 3339 instant in UTC. Dates and wall times are
// returned as they are.
func utcInstant(value string) string {
	if len(value) <= len(time.DateOnly) {
		return value
	}
	at, err := time.Parse(time.RFC3339, value)
	if err != nil {
		return value
	}
	return at.UTC().Format(time.RFC3339)
}

// InvitationOrder is how an invitation's version relates to a saved copy.
type InvitationOrder int

const (
	InvitationOlder InvitationOrder = -1
	InvitationSame  InvitationOrder = 0
	InvitationNewer InvitationOrder = 1
)

// CompareInvitation orders the invitation against the saved event by
// SEQUENCE, then DTSTAMP (RFC 5546 section 2.1.5). An invitation for one
// occurrence is compared with that occurrence's saved exception, or with the
// series when it has none. An unreadable saved copy counts as older.
func CompareInvitation(stored string, inv Invitation) InvitationOrder {
	cal, err := decodeCalendar(stored)
	if err != nil {
		return InvitationNewer
	}
	saved := savedComponent(cal, inv.RecurrenceID)
	if saved == nil {
		return InvitationNewer
	}
	sequence, stamp := componentVersion(saved)
	switch {
	case inv.Sequence > sequence:
		return InvitationNewer
	case inv.Sequence < sequence:
		return InvitationOlder
	case inv.Stamp.After(stamp):
		return InvitationNewer
	case inv.Stamp.Before(stamp):
		return InvitationOlder
	}
	return InvitationSame
}

// savedComponent finds the saved exception for recurrenceID, or the series
// master.
func savedComponent(cal *ical.Calendar, recurrenceID string) *ical.Component {
	var master *ical.Component
	var clocks *occurrenceClocks
	for _, event := range cal.Events() {
		rid := event.Props.Get(ical.PropRecurrenceID)
		if rid == nil {
			master = event.Component
			continue
		}
		if recurrenceID == "" {
			continue
		}
		if sameRecurrenceID(rid, recurrenceID) {
			return event.Component
		}
		if clocks == nil {
			c := newOccurrenceClocks(cal, maxCalendarWall(cal).AddDate(0, 0, 2))
			clocks = &c
		}
		if oid, err := clocks.parse(rid); err == nil && oid.key() == recurrenceID {
			return event.Component
		}
	}
	return master
}

func sameRecurrenceID(prop *ical.Prop, recurrenceID string) bool {
	value, _, err := projectDateTime(prop)
	return err == nil && utcInstant(value) == recurrenceID
}

func hasMasterEvent(cal *ical.Calendar) bool {
	for _, event := range cal.Events() {
		if event.Props.Get(ical.PropRecurrenceID) == nil {
			return true
		}
	}
	return false
}

func maxCalendarWall(cal *ical.Calendar) time.Time {
	var maxWall time.Time
	for _, event := range cal.Events() {
		for _, name := range []string{ical.PropDateTimeStart, ical.PropDateTimeEnd, ical.PropRecurrenceID} {
			if prop := event.Props.Get(name); prop != nil {
				if wall, err := recurrenceWall(prop); err == nil && wall.After(maxWall) {
					maxWall = wall
				}
			}
		}
	}
	return maxWall
}

func recurrencePropKey(prop *ical.Prop, clocks *occurrenceClocks) (string, bool) {
	if prop == nil {
		return "", false
	}
	if clocks != nil {
		if oid, err := clocks.parse(prop); err == nil {
			return oid.key(), true
		}
	}
	value, _, err := projectDateTime(prop)
	if err != nil {
		return "", false
	}
	return utcInstant(value), true
}

// ApplyInvitation applies an organizer's update (REQUEST) or cancellation
// (CANCEL) to the saved event with the same UID. A message for the whole
// series replaces it (merging preserved standalone RECURRENCE-ID overrides
// when a full-series REQUEST arrives after standalone occurrence answers), or
// deletes it when cancelled (deleted is true). A message for single
// occurrences replaces or adds those exceptions, and a cancelled occurrence is
// kept as a STATUS:CANCELLED exception so the series skips it. The caller
// checks the order with CompareInvitation first.
func ApplyInvitation(stored string, inv Invitation) (applied Payload, deleted bool, err error) {
	if inv.Method != MethodRequest && inv.Method != MethodCancel {
		return Payload{}, false, ErrInvitation
	}
	cal, current, err := decodeSaved(stored, inv.UID)
	if err != nil {
		return Payload{}, false, err
	}
	if inv.RecurrenceID == "" {
		if inv.Method == MethodCancel {
			return Payload{}, true, nil
		}
		if !hasMasterEvent(cal) && inv.Event.Recurring {
			return mergeStandaloneIntoSeries(cal, inv.Stored)
		}
		applied, err = Inspect(inv.Stored)
		return applied, false, err
	}
	if !current.Recurring {
		return Payload{}, false, ErrInvitation
	}
	savedClocks := newOccurrenceClocks(cal, maxCalendarWall(cal).AddDate(0, 0, 2))
	invClocks := newOccurrenceClocks(inv.cal, maxCalendarWall(inv.cal).AddDate(0, 0, 2))
	for _, event := range inv.cal.Events() {
		rid := event.Props.Get(ical.PropRecurrenceID)
		if rid == nil {
			continue
		}
		override := ical.NewComponent(ical.CompEvent)
		for name, props := range event.Props {
			override.Props[name] = props
		}
		if override.Props.Get(ical.PropDateTimeStart) == nil {
			start := *rid
			start.Name = ical.PropDateTimeStart
			override.Props.Set(&start)
		}
		if inv.Method == MethodCancel {
			override.Props.SetText(ical.PropStatus, "CANCELLED")
		}
		ridKey, ok := recurrencePropKey(rid, &invClocks)
		if !ok {
			return Payload{}, false, ErrInvitation
		}
		kept := make([]*ical.Component, 0, len(cal.Children)+1)
		for _, child := range cal.Children {
			if child.Name == ical.CompEvent {
				if saved := child.Props.Get(ical.PropRecurrenceID); saved != nil {
					if savedKey, sok := recurrencePropKey(saved, &savedClocks); sok && savedKey == ridKey {
						continue
					}
				}
			}
			kept = append(kept, child)
		}
		kept = append(kept, override)
		cal.Children = kept
	}
	addTimezones(cal, inv.cal)
	raw, err := encodeCalendar(cal)
	if err != nil {
		return Payload{}, false, err
	}
	applied, err = Inspect(raw)
	return applied, false, err
}

// mergeStandaloneIntoSeries merges existing standalone RECURRENCE-ID overrides
// (including their recorded PARTSTAT and details) into an arriving full-series
// REQUEST when the override's RECURRENCE-ID still belongs to the new series
// and is not superseded by a higher master SEQUENCE or a strictly newer
// incoming override (by SEQUENCE, then DTSTAMP) for that RECURRENCE-ID.
func mergeStandaloneIntoSeries(standaloneCal *ical.Calendar, incomingStored string) (Payload, bool, error) {
	merged, err := decodeCalendar(incomingStored)
	if err != nil {
		return Payload{}, false, ErrInvitation
	}
	masterSeq := 0
	if master := savedComponent(merged, ""); master != nil {
		masterSeq, _ = componentVersion(master)
	}
	savedClocks := newOccurrenceClocks(standaloneCal, maxCalendarWall(standaloneCal).AddDate(0, 0, 2))
	mergedClocks := newOccurrenceClocks(merged, maxCalendarWall(merged).AddDate(0, 0, 2))
	for _, savedEv := range standaloneCal.Events() {
		savedRID := savedEv.Props.Get(ical.PropRecurrenceID)
		if savedRID == nil {
			continue
		}
		savedKey, ok := recurrencePropKey(savedRID, &savedClocks)
		if !ok {
			continue
		}
		savedSeq, savedStamp := componentVersion(savedEv.Component)
		matchedIdx := -1
		for i, child := range merged.Children {
			if child.Name != ical.CompEvent {
				continue
			}
			incRID := child.Props.Get(ical.PropRecurrenceID)
			if incRID == nil {
				continue
			}
			if incKey, iok := recurrencePropKey(incRID, &mergedClocks); iok && incKey == savedKey {
				matchedIdx = i
				break
			}
		}
		if matchedIdx >= 0 {
			incSeq, incStamp := componentVersion(merged.Children[matchedIdx])
			superseded := masterSeq > savedSeq || incSeq > savedSeq || (incSeq == savedSeq && incStamp.After(savedStamp))
			if !superseded {
				merged.Children[matchedIdx] = savedEv.Component
			}
		} else {
			if masterSeq > savedSeq {
				continue
			}
			if _, selErr := readSeriesSelection(context.Background(), incomingStored, savedKey); errors.Is(selErr, ErrOccurrenceNotFound) {
				continue
			}
			merged.Children = append(merged.Children, savedEv.Component)
		}
	}
	addTimezones(merged, standaloneCal)
	raw, err := encodeCalendar(merged)
	if err != nil {
		return Payload{}, false, err
	}
	applied, err := Inspect(raw)
	return applied, false, err
}

// ApplyReply records an attendee's answer from an iMIP REPLY on the saved
// event with the same UID. For a single-occurrence reply (inv.RecurrenceID !=
// ""), it materializes or updates the matching RECURRENCE-ID override and
// marks X-OUTPOST-REPLY-SEQUENCE / X-OUTPOST-REPLY-STAMP on that override's
// ATTENDEE line only. A reply from someone the event does not invite returns
// ErrNotInvited.
func ApplyReply(stored string, inv Invitation) (Payload, Party, error) {
	if inv.Method != MethodReply || len(inv.Attendees) != 1 || inv.multipleOccurrences() {
		return Payload{}, Party{}, ErrInvitation
	}
	attendee := inv.Attendees[0]
	switch attendee.Status {
	case ParticipationAccepted, ParticipationTentative, ParticipationDeclined:
	default:
		return Payload{}, Party{}, ErrInvitation
	}
	_, current, err := decodeSaved(stored, inv.UID)
	if err != nil {
		return Payload{}, Party{}, err
	}
	if inv.RecurrenceID != "" {
		if !current.Recurring {
			return Payload{}, Party{}, ErrInvitation
		}
		applied, err := RespondOccurrence(stored, attendee.Address, inv.RecurrenceID, attendee.Status)
		if err != nil {
			return Payload{}, Party{}, err
		}
		marked, err := markReplyForOccurrence(applied.Raw, attendee.Address, inv.RecurrenceID, inv.Sequence, inv.Stamp)
		if err != nil {
			return Payload{}, Party{}, err
		}
		applied, err = Inspect(marked)
		return applied, attendee, err
	}
	applied, err := Respond(stored, attendee.Address, attendee.Status)
	if err != nil {
		return Payload{}, Party{}, err
	}
	applied, err = Inspect(markReply(applied.Raw, attendee.Address, inv.Sequence, inv.Stamp))
	return applied, attendee, err
}

// Outpost remembers the version of the reply it last took from each
// attendee on the attendee's own ATTENDEE line, so a reply that arrives late
// cannot undo a newer one. The marks are never mailed (see publicProps).
const (
	replySequenceParam = privateParamPrefix + "REPLY-SEQUENCE"
	replyStampParam    = privateParamPrefix + "REPLY-STAMP"
)

func markReply(raw, address string, sequence int, stamp time.Time) string {
	key := AttendeeKey(address)
	return rewriteEventLines(raw, false, func(out *strings.Builder, line, name string, delimiter int) bool {
		if name != ical.PropAttendee {
			return false
		}
		email, ok := attendeeEmail(line[delimiter+1:])
		if !ok || AttendeeKey(email) != key {
			return false
		}
		header := withoutParam(withoutParam(line[:delimiter], replySequenceParam), replyStampParam)
		writeContentLine(out, header+";"+replySequenceParam+"="+strconv.Itoa(sequence)+
			";"+replyStampParam+"="+stamp.UTC().Format("20060102T150405Z")+line[delimiter:])
		return true
	})
}

func markReplyForOccurrence(raw, address, recurrenceID string, sequence int, stamp time.Time) (string, error) {
	cal, err := decodeCalendar(raw)
	if err != nil {
		return "", ErrInvitation
	}
	want := utcInstant(strings.TrimSpace(recurrenceID))
	clocks := newOccurrenceClocks(cal, maxCalendarWall(cal).AddDate(0, 0, 2))
	components := calendarComponents(raw, ical.CompEvent)
	for i, event := range cal.Events() {
		if i >= len(components) {
			break
		}
		rid := event.Props.Get(ical.PropRecurrenceID)
		if rid == nil || strings.EqualFold(rid.Params.Get("RANGE"), "THISANDFUTURE") {
			continue
		}
		matched := sameRecurrenceID(rid, want)
		if !matched {
			if oid, err := clocks.parse(rid); err == nil && oid.key() == want {
				matched = true
			}
		}
		if !matched {
			continue
		}
		const begin = "BEGIN:VCALENDAR\r\n"
		const end = "END:VCALENDAR\r\n"
		wrapped := markReply(begin+components[i].raw+end, address, sequence, stamp)
		updated := wrapped[len(begin) : len(wrapped)-len(end)]
		return raw[:components[i].start] + updated + raw[components[i].end:], nil
	}
	return "", ErrOccurrenceNotFound
}

// ReplyIsNewer reports whether an attendee's REPLY is newer than both the
// saved event's version and the last reply taken from that attendee, by
// SEQUENCE and then DTSTAMP (RFC 5546 section 2.1.5). An older reply that
// arrives late must not undo a newer answer.
func ReplyIsNewer(stored string, inv Invitation) bool {
	if inv.Method != MethodReply || len(inv.Attendees) != 1 || inv.multipleOccurrences() {
		return false
	}
	switch inv.Attendees[0].Status {
	case ParticipationAccepted, ParticipationTentative, ParticipationDeclined:
	default:
		return false
	}
	var target *ical.Component
	var eventSeq int
	if inv.RecurrenceID != "" {
		sel, err := readSeriesSelection(context.Background(), stored, inv.RecurrenceID)
		if err != nil {
			return false
		}
		target = sel.master.event.Component
		if sel.effective != nil {
			target = sel.effective.event.Component
		}
		if target == nil {
			return false
		}
		eventSeq, _ = componentVersion(target)
		if target.Props.Get(ical.PropSequence) == nil && sel.master.event.Component != nil {
			eventSeq, _ = componentVersion(sel.master.event.Component)
		}
	} else {
		cal, err := decodeCalendar(stored)
		if err != nil {
			return false
		}
		target = savedComponent(cal, "")
		if target == nil {
			return false
		}
		eventSeq, _ = componentVersion(target)
	}
	if inv.Sequence < eventSeq {
		return false
	}
	key := AttendeeKey(inv.Attendees[0].Address)
	for _, prop := range target.Props.Values(ical.PropAttendee) {
		address, ok := attendeeEmail(prop.Value)
		if !ok || AttendeeKey(address) != key {
			continue
		}
		taken, err := strconv.Atoi(prop.Params.Get(replySequenceParam))
		if err != nil {
			return true
		}
		stamp, err := time.Parse("20060102T150405Z", prop.Params.Get(replyStampParam))
		if err != nil {
			return inv.Sequence > taken
		}
		return inv.Sequence > taken || (inv.Sequence == taken && inv.Stamp.After(stamp))
	}
	return false
}

func decodeSaved(stored, uid string) (*ical.Calendar, Payload, error) {
	cal, err := decodeCalendar(stored)
	if err != nil {
		return nil, Payload{}, ErrInvitation
	}
	_, current, err := projectCalendar(cal, stored)
	if err != nil || current.UID != uid {
		return nil, Payload{}, ErrInvitation
	}
	return cal, current, nil
}

// addTimezones copies the VTIMEZONEs of from that cal does not define.
func addTimezones(cal, from *ical.Calendar) {
	have := map[string]bool{}
	for _, child := range cal.Children {
		if child.Name == ical.CompTimezone {
			tzid, _ := child.Props.Text(ical.PropTimezoneID)
			have[tzid] = true
		}
	}
	var zones []*ical.Component
	for _, child := range from.Children {
		if child.Name != ical.CompTimezone {
			continue
		}
		if tzid, _ := child.Props.Text(ical.PropTimezoneID); !have[tzid] {
			have[tzid] = true
			zones = append(zones, child)
		}
	}
	cal.Children = append(zones, cal.Children...)
}

// replyProperties are copied from the invitation into each REPLY VEVENT,
// as RFC 5546 section 3.2.3 asks.
var replyProperties = []string{
	ical.PropUID, ical.PropSequence, ical.PropOrganizer, ical.PropRecurrenceID,
	ical.PropDateTimeStart, ical.PropDateTimeEnd, ical.PropDuration, ical.PropSummary,
}

// BuildReply writes the METHOD:REPLY calendar that tells the organizer the
// attendee's answer. It covers the series, or each occurrence the
// invitation names.
func BuildReply(inv Invitation, attendee Party, status string, now time.Time) ([]byte, error) {
	return BuildReplyWithComment(inv, attendee, status, "", now)
}

// BuildReplyWithComment writes the METHOD:REPLY calendar that tells the
// organizer the attendee's answer, optionally adding an RFC 5545 COMMENT
// property on each reply VEVENT when comment is non-empty.
func BuildReplyWithComment(inv Invitation, attendee Party, status, comment string, now time.Time) ([]byte, error) {
	partstat, ok := participationStatus[status]
	if !ok || status == ParticipationNeedsAction || !ValidAttendee(attendee.Address) {
		return nil, errors.New("choose accepted, tentative or declined for a valid address")
	}
	trimmedComment := strings.TrimSpace(comment)
	reply := ical.NewCalendar()
	reply.Props.SetText(ical.PropProductID, "-//Outpost//Calendar//EN")
	reply.Props.SetText(ical.PropVersion, "2.0")
	reply.Props.SetText(ical.PropMethod, "REPLY")
	zones := map[string]bool{}
	for _, event := range inv.cal.Events() {
		if inv.RecurrenceID == "" && event.Props.Get(ical.PropRecurrenceID) != nil {
			continue
		}
		answer := ical.NewComponent(ical.CompEvent)
		for _, name := range replyProperties {
			if props := event.Props.Values(name); len(props) > 0 {
				answer.Props[name] = props
				for _, prop := range props {
					if zone := prop.Params.Get(ical.ParamTimezoneID); zone != "" {
						zones[zone] = true
					}
				}
			}
		}
		answer.Props.SetDateTime(ical.PropDateTimeStamp, now.UTC())
		prop := ical.NewProp(ical.PropAttendee)
		prop.Value = "mailto:" + attendee.Address
		prop.Params.Set(ical.ParamParticipationStatus, partstat)
		if name := paramText(attendee.Name); name != "" {
			prop.Params.Set(ical.ParamCommonName, name)
		}
		answer.Props.Set(prop)
		if trimmedComment != "" {
			answer.Props.SetText(ical.PropComment, trimmedComment)
		}
		reply.Children = append(reply.Children, answer)
	}
	for _, child := range inv.cal.Children {
		if child.Name != ical.CompTimezone {
			continue
		}
		if tzid, _ := child.Props.Text(ical.PropTimezoneID); zones[tzid] {
			reply.Children = append([]*ical.Component{child}, reply.Children...)
		}
	}
	return encodeMessage(reply)
}

// BuildOccurrenceReply writes an RFC 5546 single-occurrence METHOD:REPLY for
// one date of a saved recurring invitation. It carries RECURRENCE-ID
// preserving the series' DTSTART value type, TZID, or UTC format (or copies
// the matching detached RECURRENCE-ID override when present) along with any
// required VTIMEZONE components.
func BuildOccurrenceReply(inv Invitation, recurrenceID string, attendee Party, status string, now time.Time) ([]byte, error) {
	return BuildOccurrenceReplyWithComment(inv, recurrenceID, attendee, status, "", now)
}

// BuildOccurrenceReplyWithComment writes an RFC 5546 single-occurrence
// METHOD:REPLY with an optional RFC 5545 COMMENT property on the reply VEVENT.
func BuildOccurrenceReplyWithComment(inv Invitation, recurrenceID string, attendee Party, status, comment string, now time.Time) ([]byte, error) {
	partstat, ok := participationStatus[status]
	if !ok || status == ParticipationNeedsAction || !ValidAttendee(attendee.Address) {
		return nil, errors.New("choose accepted, tentative or declined for a valid address")
	}
	recurrenceID = strings.TrimSpace(recurrenceID)
	if recurrenceID == "" || inv.cal == nil {
		return nil, errors.New("supply an occurrence identity")
	}
	want := utcInstant(recurrenceID)
	through, err := recurrenceKeyTime(want)
	if err != nil {
		return nil, errors.New("supply a valid occurrence identity")
	}
	clocks := newOccurrenceClocks(inv.cal, through.AddDate(0, 0, 2))
	var master, exact *ical.Component
	for _, event := range inv.cal.Events() {
		rid := event.Props.Get(ical.PropRecurrenceID)
		if rid == nil {
			if master == nil {
				master = event.Component
			}
			continue
		}
		if exact == nil {
			if sameRecurrenceID(rid, want) {
				exact = event.Component
			} else if oid, err := clocks.parse(rid); err == nil && oid.key() == want {
				exact = event.Component
			}
		}
		if master != nil && exact != nil {
			break
		}
	}

	answer := ical.NewComponent(ical.CompEvent)
	zones := map[string]bool{}
	recordZones := func(props []ical.Prop) {
		for _, prop := range props {
			if zone := prop.Params.Get(ical.ParamTimezoneID); zone != "" {
				zones[zone] = true
			}
		}
	}

	var firstAt, lastAt time.Time
	recordRange := func(at time.Time) {
		if at.IsZero() {
			return
		}
		if firstAt.IsZero() || at.Before(firstAt) {
			firstAt = at
		}
		if lastAt.IsZero() || at.After(lastAt) {
			lastAt = at
		}
	}

	if exact != nil {
		for _, name := range replyProperties {
			props := publicProps(exact.Props.Values(name))
			if len(props) == 0 && master != nil && (name == ical.PropOrganizer || name == ical.PropSequence || name == ical.PropUID) {
				props = publicProps(master.Props.Values(name))
			}
			if len(props) == 0 {
				continue
			}
			if name == ical.PropRecurrenceID {
				for i := range props {
					props[i].Params.Del("RANGE")
				}
			}
			answer.Props[name] = props
			recordZones(props)
		}
		for _, name := range []string{ical.PropRecurrenceID, ical.PropDateTimeStart, ical.PropDateTimeEnd} {
			if prop := answer.Props.Get(name); prop != nil {
				if parsed, err := clocks.parse(prop); err == nil && parsed.absolute {
					recordRange(parsed.at)
				}
			}
		}
	} else {
		if master == nil {
			return nil, ErrInvitation
		}
		startProp := master.Props.Get(ical.PropDateTimeStart)
		if startProp == nil {
			return nil, ErrInvitation
		}
		masterStart, err := clocks.parse(startProp)
		if err != nil {
			return nil, ErrInvitation
		}
		clock := clocks.forProperty(startProp)
		occStart, err := occurrenceDateForKey(want, masterStart, clock)
		if err != nil {
			return nil, err
		}
		dur := clocks.duration(ical.Event{Component: master}, masterStart, clock)
		occEnd := dur.apply(occStart, clock)
		for _, name := range []string{ical.PropUID, ical.PropSequence, ical.PropOrganizer, ical.PropSummary} {
			if props := publicProps(master.Props.Values(name)); len(props) > 0 {
				answer.Props[name] = props
			}
		}
		ridProp := propFromOccurrenceDate(ical.PropRecurrenceID, occStart)
		dtStartProp := propFromOccurrenceDate(ical.PropDateTimeStart, occStart)
		answer.Props.Set(ridProp)
		answer.Props.Set(dtStartProp)
		recordZones([]ical.Prop{*ridProp, *dtStartProp})
		if master.Props.Get(ical.PropDateTimeEnd) != nil {
			dtEndProp := propFromOccurrenceDate(ical.PropDateTimeEnd, occEnd)
			answer.Props.Set(dtEndProp)
			recordZones([]ical.Prop{*dtEndProp})
		} else if props := publicProps(master.Props.Values(ical.PropDuration)); len(props) > 0 {
			answer.Props[ical.PropDuration] = props
		}
		if occStart.absolute {
			recordRange(occStart.at)
		}
		if occEnd.absolute {
			recordRange(occEnd.at)
		}
	}

	answer.Props.SetDateTime(ical.PropDateTimeStamp, now.UTC())
	prop := ical.NewProp(ical.PropAttendee)
	prop.Value = "mailto:" + attendee.Address
	prop.Params.Set(ical.ParamParticipationStatus, partstat)
	if name := paramText(attendee.Name); name != "" {
		prop.Params.Set(ical.ParamCommonName, name)
	}
	answer.Props.Set(prop)
	if trimmedComment := strings.TrimSpace(comment); trimmedComment != "" {
		answer.Props.SetText(ical.PropComment, trimmedComment)
	}

	reply := ical.NewCalendar()
	reply.Props.SetText(ical.PropProductID, "-//Outpost//Calendar//EN")
	reply.Props.SetText(ical.PropVersion, "2.0")
	reply.Props.SetText(ical.PropMethod, "REPLY")
	includedZones := map[string]bool{}
	for _, child := range inv.cal.Children {
		if child.Name != ical.CompTimezone {
			continue
		}
		if tzid, _ := child.Props.Text(ical.PropTimezoneID); zones[tzid] && !includedZones[tzid] {
			includedZones[tzid] = true
			reply.Children = append(reply.Children, publicComponent(child))
		}
	}
	if !firstAt.IsZero() {
		missing := make([]string, 0, len(zones))
		for zone := range zones {
			if !includedZones[zone] {
				missing = append(missing, zone)
			}
		}
		slices.Sort(missing)
		for _, zone := range missing {
			if def := TimezoneDefinition(zone, firstAt, lastAt, false); def != "" {
				if tzCal, err := decodeCalendar("BEGIN:VCALENDAR\r\nVERSION:2.0\r\n" + def + "END:VCALENDAR\r\n"); err == nil {
					for _, child := range tzCal.Children {
						if child.Name == ical.CompTimezone {
							reply.Children = append(reply.Children, publicComponent(child))
						}
					}
				}
			}
		}
	}
	reply.Children = append(reply.Children, answer)
	return encodeMessage(reply)
}

func occurrenceDateForKey(want string, masterStart occurrenceDate, clock occurrenceClock) (occurrenceDate, error) {
	if masterStart.date {
		day, err := time.Parse(time.DateOnly, want)
		if err != nil {
			return occurrenceDate{}, errors.New("supply a date occurrence identity for an all-day series")
		}
		return occurrenceDate{wall: day, at: day, date: true, valid: true}, nil
	}
	if masterStart.absolute {
		at, err := time.Parse(time.RFC3339, want)
		if err != nil {
			return occurrenceDate{}, errors.New("supply a timestamp occurrence identity")
		}
		return clock.fromInstant(at.UTC()), nil
	}
	wall, err := time.Parse("2006-01-02T15:04:05", want)
	if err != nil {
		return occurrenceDate{}, errors.New("supply a local wall time occurrence identity")
	}
	return occurrenceDate{wall: wall, at: wall, zone: masterStart.zone, valid: true}, nil
}

func propFromOccurrenceDate(name string, at occurrenceDate) *ical.Prop {
	prop := ical.NewProp(name)
	if at.date {
		prop.SetDate(at.wall)
		return prop
	}
	prop.Value = at.wall.Format(icalDateTime)
	switch at.zone {
	case "UTC":
		prop.Value += "Z"
	case "":
	default:
		prop.Params.Set(ical.ParamTimezoneID, at.zone)
	}
	return prop
}

// paramText makes a display name safe as a parameter value: no control
// characters or double quotes, which a parameter cannot hold.
func paramText(value string) string {
	return strings.TrimSpace(strings.Map(func(r rune) rune {
		if r < 0x20 || r == 0x7f || r == '"' {
			return -1
		}
		return r
	}, value))
}

// CounterProposal describes an attendee's proposed replacement time and
// availability for a METHOD:COUNTER message.
type CounterProposal struct {
	Start        string
	End          string
	AllDay       bool
	Timezone     string
	Status       string // "tentative" (default) or "declined"
	Comment      string
	RecurrenceID string
}

// normalizeCounterStatus validates and defaults a counter-proposal's attendee
// PARTSTAT (tentative by default, or declined).
func normalizeCounterStatus(status string) (string, string, error) {
	status = strings.TrimSpace(status)
	if status == "" {
		status = ParticipationTentative
	}
	switch status {
	case ParticipationTentative, ParticipationDeclined:
		return status, participationStatus[status], nil
	default:
		return "", "", errors.New("choose tentative or declined for a counter-proposal")
	}
}

func parseCounterInstantOrWall(val, tz, fallbackTZ string) (wall time.Time, instant time.Time, resolvedTZ string, err error) {
	if _, dateErr := time.Parse(time.DateOnly, val); dateErr == nil {
		return time.Time{}, time.Time{}, "", errors.New("set all_day to true for date-only times, or provide a date and time")
	}
	if at, rfcErr := time.Parse(time.RFC3339, val); rfcErr == nil {
		if tz == "" || tz == "UTC" {
			u := at.UTC()
			return u, u, "UTC", nil
		}
		loc, locErr := time.LoadLocation(tz)
		if locErr != nil || tz == "Local" {
			return time.Time{}, time.Time{}, "", errors.New("choose an IANA time zone")
		}
		return at.In(loc), at.UTC(), tz, nil
	}
	raw := val
	if len(raw) == len("2006-01-02T15:04") {
		raw += ":00"
	}
	w, wErr := time.Parse("2006-01-02T15:04:05", raw)
	if wErr != nil {
		return time.Time{}, time.Time{}, "", errors.New("enter a valid event date and time")
	}
	effectiveTZ := tz
	if effectiveTZ == "" {
		effectiveTZ = fallbackTZ
	}
	if effectiveTZ == "" || effectiveTZ == "UTC" {
		u := time.Date(w.Year(), w.Month(), w.Day(), w.Hour(), w.Minute(), w.Second(), 0, time.UTC)
		return u, u, "UTC", nil
	}
	if effectiveTZ == "Local" {
		return time.Time{}, time.Time{}, "", errors.New("choose an IANA time zone")
	}
	loc, locErr := time.LoadLocation(effectiveTZ)
	if locErr != nil {
		return time.Time{}, time.Time{}, "", errors.New("choose an IANA time zone")
	}
	return w, zonedStart(w, loc).UTC(), effectiveTZ, nil
}

func parseCounterProposalTiming(proposal CounterProposal, fallbackTZ string) (startProp, endProp *ical.Prop, tz string, firstAt, lastAt time.Time, err error) {
	startStr := strings.TrimSpace(proposal.Start)
	endStr := strings.TrimSpace(proposal.End)
	tzStr := strings.TrimSpace(proposal.Timezone)
	if startStr == "" || endStr == "" {
		return nil, nil, "", time.Time{}, time.Time{}, errors.New("start and end are required for a counter-proposal")
	}
	if proposal.AllDay {
		startDate, err := time.Parse(time.DateOnly, startStr)
		if err != nil {
			return nil, nil, "", time.Time{}, time.Time{}, errors.New("enter a valid all-day start date (YYYY-MM-DD)")
		}
		endDate, err := time.Parse(time.DateOnly, endStr)
		if err != nil {
			return nil, nil, "", time.Time{}, time.Time{}, errors.New("enter a valid all-day end date (YYYY-MM-DD)")
		}
		if !endDate.After(startDate) {
			return nil, nil, "", time.Time{}, time.Time{}, errors.New("end must follow start")
		}
		sp := ical.NewProp(ical.PropDateTimeStart)
		sp.SetDate(startDate)
		ep := ical.NewProp(ical.PropDateTimeEnd)
		ep.SetDate(endDate)
		return sp, ep, "", time.Time{}, time.Time{}, nil
	}
	if tzStr != "" && tzStr != "UTC" {
		if _, err := time.LoadLocation(tzStr); err != nil || tzStr == "Local" {
			return nil, nil, "", time.Time{}, time.Time{}, errors.New("choose an IANA time zone")
		}
	}
	startWall, startInstant, startTZ, err := parseCounterInstantOrWall(startStr, tzStr, fallbackTZ)
	if err != nil {
		return nil, nil, "", time.Time{}, time.Time{}, err
	}
	endWall, endInstant, endTZ, err := parseCounterInstantOrWall(endStr, tzStr, startTZ)
	if err != nil {
		return nil, nil, "", time.Time{}, time.Time{}, err
	}
	if !endInstant.After(startInstant) {
		return nil, nil, "", time.Time{}, time.Time{}, errors.New("end must follow start")
	}
	makeProp := func(name string, wall time.Time, zone string) *ical.Prop {
		prop := ical.NewProp(name)
		prop.Value = wall.Format(icalDateTime)
		if zone == "UTC" {
			prop.Value += "Z"
		} else if zone != "" {
			prop.Params.Set(ical.ParamTimezoneID, zone)
		}
		return prop
	}
	return makeProp(ical.PropDateTimeStart, startWall, startTZ), makeProp(ical.PropDateTimeEnd, endWall, endTZ), startTZ, startInstant, endInstant, nil
}

// BuildCounter writes an RFC 5546 METHOD:COUNTER iCalendar proposing a new
// time for a whole event/series or a single occurrence (when
// proposal.RecurrenceID or inv.RecurrenceID is set).
func BuildCounter(inv Invitation, attendee Party, proposal CounterProposal, now time.Time) ([]byte, error) {
	_, partstat, err := normalizeCounterStatus(proposal.Status)
	if err != nil {
		return nil, err
	}
	if !ValidAttendee(attendee.Address) || inv.cal == nil {
		return nil, errors.New("supply a valid attendee and invitation")
	}
	recurrenceID := strings.TrimSpace(proposal.RecurrenceID)
	if recurrenceID == "" {
		recurrenceID = strings.TrimSpace(inv.RecurrenceID)
	}

	var master, exact, first *ical.Component
	for _, event := range inv.cal.Events() {
		if first == nil {
			first = event.Component
		}
		if event.Props.Get(ical.PropRecurrenceID) == nil {
			if master == nil {
				master = event.Component
			}
		}
	}
	counterEv := ical.NewComponent(ical.CompEvent)
	zones := map[string]bool{}
	recordZones := func(props []ical.Prop) {
		for _, prop := range props {
			if zone := prop.Params.Get(ical.ParamTimezoneID); zone != "" {
				zones[zone] = true
			}
		}
	}
	var firstAt, lastAt time.Time
	recordRange := func(at time.Time) {
		if at.IsZero() {
			return
		}
		if firstAt.IsZero() || at.Before(firstAt) {
			firstAt = at
		}
		if lastAt.IsZero() || at.After(lastAt) {
			lastAt = at
		}
	}

	copyProps := []string{ical.PropUID, ical.PropOrganizer, ical.PropSequence, ical.PropSummary, ical.PropLocation}
	var source *ical.Component

	if recurrenceID != "" {
		want := utcInstant(recurrenceID)
		through, err := recurrenceKeyTime(want)
		if err != nil {
			return nil, errors.New("supply a valid occurrence identity")
		}
		clocks := newOccurrenceClocks(inv.cal, through.AddDate(0, 0, 2))
		for _, event := range inv.cal.Events() {
			rid := event.Props.Get(ical.PropRecurrenceID)
			if rid == nil {
				continue
			}
			if sameRecurrenceID(rid, want) {
				exact = event.Component
				break
			}
			if oid, oerr := clocks.parse(rid); oerr == nil && oid.key() == want {
				exact = event.Component
				break
			}
		}
		if exact != nil {
			source = exact
			for _, name := range copyProps {
				props := publicProps(exact.Props.Values(name))
				if len(props) == 0 && master != nil {
					props = publicProps(master.Props.Values(name))
				}
				if len(props) > 0 {
					counterEv.Props[name] = props
				}
			}
			ridProps := publicProps(exact.Props.Values(ical.PropRecurrenceID))
			for i := range ridProps {
				ridProps[i].Params.Del("RANGE")
			}
			counterEv.Props[ical.PropRecurrenceID] = ridProps
			recordZones(ridProps)
			if rid := counterEv.Props.Get(ical.PropRecurrenceID); rid != nil {
				if parsed, perr := clocks.parse(rid); perr == nil && parsed.absolute {
					recordRange(parsed.at)
				}
			}
		} else {
			if master == nil {
				return nil, ErrInvitation
			}
			source = master
			startProp := master.Props.Get(ical.PropDateTimeStart)
			if startProp == nil {
				return nil, ErrInvitation
			}
			masterStart, err := clocks.parse(startProp)
			if err != nil {
				return nil, ErrInvitation
			}
			clock := clocks.forProperty(startProp)
			occStart, err := occurrenceDateForKey(want, masterStart, clock)
			if err != nil {
				return nil, err
			}
			for _, name := range copyProps {
				if props := publicProps(master.Props.Values(name)); len(props) > 0 {
					counterEv.Props[name] = props
				}
			}
			ridProp := propFromOccurrenceDate(ical.PropRecurrenceID, occStart)
			counterEv.Props.Set(ridProp)
			recordZones([]ical.Prop{*ridProp})
			if occStart.absolute {
				recordRange(occStart.at)
			}
		}
	} else {
		source = master
		if source == nil {
			source = first
		}
		if source == nil {
			return nil, ErrInvitation
		}
		for _, name := range copyProps {
			if props := publicProps(source.Props.Values(name)); len(props) > 0 {
				counterEv.Props[name] = props
			}
		}
	}

	fallbackTZ := inv.Event.Details.Timezone
	if source != nil {
		if sp := source.Props.Get(ical.PropDateTimeStart); sp != nil {
			if tz := sp.Params.Get(ical.ParamTimezoneID); tz != "" {
				fallbackTZ = tz
			} else if strings.HasSuffix(sp.Value, "Z") {
				fallbackTZ = "UTC"
			}
		}
	}
	startProp, endProp, _, propFirst, propLast, err := parseCounterProposalTiming(proposal, fallbackTZ)
	if err != nil {
		return nil, err
	}
	counterEv.Props.Set(startProp)
	counterEv.Props.Set(endProp)
	recordZones([]ical.Prop{*startProp, *endProp})
	recordRange(propFirst)
	recordRange(propLast)

	if counterEv.Props.Get(ical.PropSummary) == nil {
		counterEv.Props.SetText(ical.PropSummary, "")
	}
	if counterEv.Props.Get(ical.PropSequence) == nil {
		counterEv.Props.SetText(ical.PropSequence, strconv.Itoa(inv.Sequence))
	}
	counterEv.Props.SetDateTime(ical.PropDateTimeStamp, now.UTC())

	att := ical.NewProp(ical.PropAttendee)
	att.Value = mailtoURI(attendee.Address)
	att.Params.Set(ical.ParamParticipationStatus, partstat)
	if name := paramText(attendee.Name); name != "" {
		att.Params.Set(ical.ParamCommonName, name)
	}
	counterEv.Props.Set(att)

	if comment := strings.TrimSpace(proposal.Comment); comment != "" {
		counterEv.Props.SetText(ical.PropComment, comment)
	}

	out := ical.NewCalendar()
	out.Props.SetText(ical.PropProductID, "-//Outpost//Calendar//EN")
	out.Props.SetText(ical.PropVersion, "2.0")
	out.Props.SetText(ical.PropMethod, "COUNTER")
	appendRequiredTimezones(out, inv.cal, zones, firstAt, lastAt)
	out.Children = append(out.Children, counterEv)
	return encodeMessage(out)
}

// BuildDeclineCounter writes an RFC 5546 METHOD:DECLINECOUNTER iCalendar from
// the organizer telling the proposing attendee that their counter-proposal was
// declined.
func BuildDeclineCounter(inv Invitation, attendee Party, comment string, now time.Time) ([]byte, error) {
	if !ValidAttendee(attendee.Address) || strings.TrimSpace(inv.UID) == "" || !ValidAttendee(inv.Organizer.Address) {
		return nil, errors.New("supply a valid organizer, attendee and event UID")
	}
	ev := ical.NewComponent(ical.CompEvent)
	ev.Props.SetText(ical.PropUID, inv.UID)
	ev.Props.SetText(ical.PropSequence, strconv.Itoa(inv.Sequence))
	ev.Props.SetDateTime(ical.PropDateTimeStamp, now.UTC())

	zones := map[string]bool{}
	var firstAt, lastAt time.Time
	recordRange := func(at time.Time) {
		if at.IsZero() {
			return
		}
		if firstAt.IsZero() || at.Before(firstAt) {
			firstAt = at
		}
		if lastAt.IsZero() || at.After(lastAt) {
			lastAt = at
		}
	}

	var orgProps []ical.Prop
	if inv.cal != nil {
		for _, event := range inv.cal.Events() {
			if props := publicProps(event.Props.Values(ical.PropOrganizer)); len(props) > 0 {
				orgProps = props
				break
			}
		}
	}
	if len(orgProps) > 0 {
		ev.Props[ical.PropOrganizer] = orgProps
	} else {
		org := ical.NewProp(ical.PropOrganizer)
		org.Value = mailtoURI(inv.Organizer.Address)
		if name := paramText(inv.Organizer.Name); name != "" {
			org.Params.Set(ical.ParamCommonName, name)
		}
		ev.Props.Set(org)
	}

	if ridKey := strings.TrimSpace(inv.RecurrenceID); ridKey != "" {
		var copiedRID []ical.Prop
		if inv.cal != nil {
			for _, event := range inv.cal.Events() {
				if props := publicProps(event.Props.Values(ical.PropRecurrenceID)); len(props) > 0 {
					for i := range props {
						props[i].Params.Del("RANGE")
						if zone := props[i].Params.Get(ical.ParamTimezoneID); zone != "" {
							zones[zone] = true
						}
					}
					copiedRID = props
					break
				}
			}
		}
		if len(copiedRID) > 0 {
			ev.Props[ical.PropRecurrenceID] = copiedRID
			if inv.cal != nil {
				if through, err := recurrenceKeyTime(utcInstant(ridKey)); err == nil {
					clocks := newOccurrenceClocks(inv.cal, through.AddDate(0, 0, 2))
					if parsed, perr := clocks.parse(&copiedRID[0]); perr == nil && parsed.absolute {
						recordRange(parsed.at)
					}
				}
			}
		} else if day, err := time.Parse(time.DateOnly, ridKey); err == nil {
			ridProp := ical.NewProp(ical.PropRecurrenceID)
			ridProp.SetDate(day)
			ev.Props.Set(ridProp)
		} else if at, err := time.Parse(time.RFC3339, utcInstant(ridKey)); err == nil {
			ridProp := ical.NewProp(ical.PropRecurrenceID)
			ridProp.SetDateTime(at.UTC())
			ev.Props.Set(ridProp)
		}
	}

	att := ical.NewProp(ical.PropAttendee)
	att.Value = mailtoURI(attendee.Address)
	if name := paramText(attendee.Name); name != "" {
		att.Params.Set(ical.ParamCommonName, name)
	}
	ev.Props.Set(att)

	if trimmed := strings.TrimSpace(comment); trimmed != "" {
		ev.Props.SetText(ical.PropComment, trimmed)
	}

	out := ical.NewCalendar()
	out.Props.SetText(ical.PropProductID, "-//Outpost//Calendar//EN")
	out.Props.SetText(ical.PropVersion, "2.0")
	out.Props.SetText(ical.PropMethod, "DECLINECOUNTER")
	appendRequiredTimezones(out, inv.cal, zones, firstAt, lastAt)
	out.Children = append(out.Children, ev)
	return encodeMessage(out)
}

func appendRequiredTimezones(dst, src *ical.Calendar, zones map[string]bool, firstAt, lastAt time.Time) {
	if len(zones) == 0 {
		return
	}
	includedZones := map[string]bool{}
	if src != nil {
		for _, child := range src.Children {
			if child.Name != ical.CompTimezone {
				continue
			}
			if tzid, _ := child.Props.Text(ical.PropTimezoneID); zones[tzid] && !includedZones[tzid] {
				includedZones[tzid] = true
				dst.Children = append(dst.Children, publicComponent(child))
			}
		}
	}
	if firstAt.IsZero() {
		return
	}
	if lastAt.IsZero() {
		lastAt = firstAt
	}
	missing := make([]string, 0, len(zones))
	for zone := range zones {
		if !includedZones[zone] {
			missing = append(missing, zone)
		}
	}
	slices.Sort(missing)
	for _, zone := range missing {
		if def := TimezoneDefinition(zone, firstAt, lastAt, false); def != "" {
			if tzCal, err := decodeCalendar("BEGIN:VCALENDAR\r\nVERSION:2.0\r\n" + def + "END:VCALENDAR\r\n"); err == nil {
				for _, child := range tzCal.Children {
					if child.Name == ical.CompTimezone {
						dst.Children = append(dst.Children, publicComponent(child))
					}
				}
			}
		}
	}
}
