package providersync

import (
	"context"
	"encoding/json"
	"errors"
	"maps"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/emersion/go-ical"

	"github.com/tumbleweedlabs/outpost/internal/calendar"
)

// Google write steps.
const (
	GoogleInsert = "insert"
	GooglePatch  = "patch"
	GoogleDelete = "delete"
)

// GoogleStep is one Calendar API request of a planned write. A step without
// EventID targets the occurrence of a series that originally started at
// Original: Outpost looks the instance up first. Series names that series;
// empty means the event inserted by an earlier step.
type GoogleStep struct {
	Op              string
	EventID         string
	ETag            string
	Series          string
	Original        *GoogleTime
	Body            map[string]any
	SuppressUpdates *bool
}

// googleFields is what Outpost can send to Google for one VEVENT.
type googleFields struct {
	summary, description, location   string
	start, end                       GoogleTime
	startKey, endKey                 string
	rules                            []string // RRULE, EXRULE and RDATE lines
	exdates                          map[string]GoogleTime
	exdateOrder                      []string
	transparency, status, visibility string
	attendees                        []googlePlanAttendee
	reminders                        []GoogleReminder
	original                         *GoogleTime // the RECURRENCE-ID of an override
}

type googlePlanAttendee struct {
	email, key, name, partstat string
	optional                   bool
}

// googleObject is a parsed iCalendar object: a master event and its
// overrides keyed by occurrence.
type googleObject struct {
	master    *googleFields
	overrides map[string]googleFields
	order     []string
}

func unsupportedGoogle(reason string) error {
	return RejectedError{Message: "Google Calendar cannot take this change: " + reason}
}

// googleOccurrence keys one occurrence of a series by its original start.
func googleOccurrence(t GoogleTime) string {
	if t.Date != "" {
		return "D" + strings.ReplaceAll(t.Date, "-", "")
	}
	at, err := time.Parse(time.RFC3339, t.DateTime)
	if err != nil {
		return "?" + t.DateTime
	}
	return "T" + strconv.FormatInt(at.Unix(), 10)
}

// googleTimeKey compares two times, including the zone Google keeps.
func googleTimeKey(t GoogleTime) string {
	if t.Date != "" {
		return googleOccurrence(t)
	}
	return googleOccurrence(t) + "|" + t.TimeZone
}

// googleTimeOf converts an iCalendar date or date-time property. Floating
// times have no zone Google can keep, so they are read as UTC.
func googleTimeOf(prop *ical.Prop) (GoogleTime, time.Time, error) {
	if prop.ValueType() == ical.ValueDate || len(prop.Value) == 8 {
		day, err := time.Parse("20060102", prop.Value)
		if err != nil {
			return GoogleTime{}, time.Time{}, unsupportedGoogle("a date is not valid.")
		}
		return GoogleTime{Date: day.Format(time.DateOnly)}, day, nil
	}
	at, err := prop.DateTime(time.UTC)
	if err != nil {
		return GoogleTime{}, time.Time{}, unsupportedGoogle("it uses a time zone Google does not know.")
	}
	zone := prop.Params.Get(ical.ParamTimezoneID)
	if zone == "" || strings.HasSuffix(prop.Value, "Z") {
		zone = "UTC"
	}
	return GoogleTime{DateTime: at.Format(time.RFC3339), TimeZone: zone}, at, nil
}

func googleTimeAt(at time.Time, like GoogleTime) GoogleTime {
	if like.Date != "" {
		return GoogleTime{Date: at.Format(time.DateOnly)}
	}
	if loc, err := time.LoadLocation(like.TimeZone); err == nil {
		at = at.In(loc)
	}
	return GoogleTime{DateTime: at.Format(time.RFC3339), TimeZone: like.TimeZone}
}

// googleRuleLine writes a recurrence property back as one content line with
// its parameters in a stable order.
func googleRuleLine(prop ical.Prop) string {
	var b strings.Builder
	b.WriteString(strings.ToUpper(prop.Name))
	names := make([]string, 0, len(prop.Params))
	for name := range prop.Params {
		names = append(names, name)
	}
	slices.Sort(names)
	for _, name := range names {
		b.WriteString(";" + strings.ToUpper(name) + "=" + strings.Join(prop.Params[name], ","))
	}
	b.WriteString(":" + prop.Value)
	return b.String()
}

var googleStatusOf = map[string]string{
	"NEEDS-ACTION": "needsAction", "DECLINED": "declined", "TENTATIVE": "tentative", "ACCEPTED": "accepted",
}

func googleFieldsOf(event ical.Component) (googleFields, error) {
	var f googleFields
	text := func(name string) string {
		value, _ := event.Props.Text(name)
		return value
	}
	f.summary, f.description, f.location = text(ical.PropSummary), text(ical.PropDescription), text(ical.PropLocation)
	startProp := event.Props.Get(ical.PropDateTimeStart)
	if startProp == nil {
		return f, unsupportedGoogle("the event has no start.")
	}
	start, startAt, err := googleTimeOf(startProp)
	if err != nil {
		return f, err
	}
	f.start = start
	switch endProp, durationProp := event.Props.Get(ical.PropDateTimeEnd), event.Props.Get(ical.PropDuration); {
	case endProp != nil:
		if f.end, _, err = googleTimeOf(endProp); err != nil {
			return f, err
		}
	case durationProp != nil:
		duration, err := durationProp.Duration()
		if err != nil {
			return f, unsupportedGoogle("the event duration is not valid.")
		}
		f.end = googleTimeAt(startAt.Add(duration), start)
	case start.Date != "":
		f.end = googleTimeAt(startAt.AddDate(0, 0, 1), start)
	default:
		f.end = start
	}
	f.startKey, f.endKey = googleTimeKey(f.start), googleTimeKey(f.end)
	if prop := event.Props.Get(ical.PropRecurrenceID); prop != nil {
		original, _, err := googleTimeOf(prop)
		if err != nil {
			return f, err
		}
		f.original = &original
	}
	for _, name := range []string{ical.PropRecurrenceRule, "EXRULE", ical.PropRecurrenceDates} {
		for _, prop := range event.Props.Values(name) {
			f.rules = append(f.rules, googleRuleLine(prop))
		}
	}
	slices.Sort(f.rules)
	f.exdates = map[string]GoogleTime{}
	for _, prop := range event.Props.Values(ical.PropExceptionDates) {
		for _, value := range strings.Split(prop.Value, ",") {
			one := prop
			one.Value = strings.TrimSpace(value)
			at, _, err := googleTimeOf(&one)
			if err != nil {
				return f, err
			}
			key := googleOccurrence(at)
			if _, seen := f.exdates[key]; !seen {
				f.exdateOrder = append(f.exdateOrder, key)
			}
			f.exdates[key] = at
		}
	}
	f.transparency = "opaque"
	if strings.EqualFold(text(ical.PropTransparency), "TRANSPARENT") {
		f.transparency = "transparent"
	}
	switch strings.ToUpper(text(ical.PropStatus)) {
	case "CONFIRMED":
		f.status = "confirmed"
	case "TENTATIVE":
		f.status = "tentative"
	}
	switch strings.ToUpper(text(ical.PropClass)) {
	case "PUBLIC":
		f.visibility = "public"
	case "PRIVATE":
		f.visibility = "private"
	case "CONFIDENTIAL":
		f.visibility = "confidential"
	}
	for _, prop := range event.Props.Values(ical.PropAttendee) {
		email, ok := googleMailto(prop.Value)
		if !ok {
			continue
		}
		f.attendees = append(f.attendees, googlePlanAttendee{
			email: email, key: calendar.AttendeeKey(email), name: prop.Params.Get(ical.ParamCommonName),
			partstat: strings.ToUpper(prop.Params.Get(ical.ParamParticipationStatus)),
			optional: strings.EqualFold(prop.Params.Get(ical.ParamRole), "OPT-PARTICIPANT"),
		})
	}
	for _, alarm := range event.Children {
		if alarm.Name != ical.CompAlarm {
			continue
		}
		trigger := alarm.Props.Get(ical.PropTrigger)
		if trigger == nil || strings.EqualFold(trigger.Params.Get(ical.ParamValue), "DATE-TIME") || strings.EqualFold(trigger.Params.Get("RELATED"), "END") {
			continue
		}
		offset, err := trigger.Duration()
		if err != nil || offset > 0 {
			continue // Google only reminds before the start.
		}
		method := "popup"
		action, _ := alarm.Props.Text(ical.PropAction)
		switch strings.ToUpper(action) {
		case "EMAIL":
			method = "email"
		case "DISPLAY", "AUDIO":
		default:
			continue
		}
		f.reminders = append(f.reminders, GoogleReminder{Method: method, Minutes: int(-offset / time.Minute)})
	}
	slices.SortFunc(f.reminders, func(a, b GoogleReminder) int {
		if c := strings.Compare(a.Method, b.Method); c != 0 {
			return c
		}
		return a.Minutes - b.Minutes
	})
	return f, nil
}

func googleMailto(value string) (string, bool) {
	if len(value) < len("mailto:") || !strings.EqualFold(value[:len("mailto:")], "mailto:") {
		return "", false
	}
	address, err := url.PathUnescape(value[len("mailto:"):])
	return address, err == nil && validAddress(address)
}

// parseGoogleObject reads an iCalendar object as Google sees it.
func parseGoogleObject(raw string) (googleObject, error) {
	object := googleObject{overrides: map[string]googleFields{}}
	cal, err := ical.NewDecoder(strings.NewReader(raw)).Decode()
	if err != nil {
		return object, unsupportedGoogle("the event could not be read.")
	}
	for _, event := range cal.Events() {
		fields, err := googleFieldsOf(*event.Component)
		if err != nil {
			return object, err
		}
		if fields.original == nil {
			if object.master != nil {
				return object, unsupportedGoogle("the object holds more than one event.")
			}
			object.master = &fields
			continue
		}
		key := googleOccurrence(*fields.original)
		if _, seen := object.overrides[key]; !seen {
			object.order = append(object.order, key)
		}
		object.overrides[key] = fields
	}
	if object.master == nil {
		return object, unsupportedGoogle("changing single occurrences without their series is not supported.")
	}
	return object, nil
}

// googleObjectPieces picks the pieces behind one object href, the way
// GoogleObjects groups them.
func googleObjectPieces(pieces []GoogleEvent, href string) (*GoogleEvent, []GoogleEvent) {
	pieces = slices.Clone(pieces)
	slices.SortFunc(pieces, func(a, b GoogleEvent) int { return strings.Compare(a.ID, b.ID) })
	if id, ok := strings.CutPrefix(href, GoogleInstancePrefix); ok {
		for i := range pieces {
			if pieces[i].ID == id {
				return &pieces[i], nil
			}
		}
		return nil, nil
	}
	var master *GoogleEvent
	var instances []GoogleEvent
	for i := range pieces {
		switch {
		case pieces[i].ICalUID != href:
		case pieces[i].Instance():
			instances = append(instances, pieces[i])
		case master == nil:
			master = &pieces[i]
		}
	}
	return master, instances
}

// GoogleObjectFor rebuilds the object at href from the stored pieces. It
// returns nil when Google has no such object.
func GoogleObjectFor(pieces []GoogleEvent, href string, defaults []GoogleReminder, account string) *Object {
	for _, object := range GoogleObjects(pieces, defaults, account) {
		if object.Href == href {
			return &object
		}
	}
	return nil
}

// googleRawAttendees reads the attendee resources of a piece as Google sent
// them, so a change keeps the fields Outpost does not map.
func googleRawAttendees(event *GoogleEvent) []map[string]any {
	if event == nil || len(event.Raw) == 0 {
		return nil
	}
	var body struct {
		Attendees []map[string]any `json:"attendees"`
	}
	if json.Unmarshal(event.Raw, &body) != nil {
		return nil
	}
	return body.Attendees
}

// googleAttendees builds the new attendee list: Google's entries for the
// people who stay, with their other fields kept, then the new ones. Only the
// account's own response (and optional comment) is sent; Google keeps everyone
// else's.
func googleAttendees(raw []map[string]any, base, local []googlePlanAttendee, account, comment string) ([]map[string]any, bool) {
	before := make(map[string]googlePlanAttendee, len(base))
	for _, a := range base {
		before[a.key] = a
	}
	after := make(map[string]googlePlanAttendee, len(local))
	for _, a := range local {
		after[a.key] = a
	}
	accountKey := ""
	if validAddress(account) {
		accountKey = calendar.AttendeeKey(account)
	}
	comment = strings.TrimSpace(comment)
	changed := false
	out := make([]map[string]any, 0, len(local))
	seen := map[string]bool{}
	for _, entry := range raw {
		email, _ := entry["email"].(string)
		if !validAddress(email) {
			out = append(out, entry) // Not shown in Outpost, so never changed.
			continue
		}
		key := calendar.AttendeeKey(email)
		wanted, ok := after[key]
		if !ok {
			changed = true
			continue
		}
		seen[key] = true
		entry = copyMap(entry)
		was := before[key]
		if wanted.optional != was.optional {
			entry["optional"] = wanted.optional
			changed = true
		}
		self, _ := entry["self"].(bool)
		if isSelf := self || key == accountKey; isSelf {
			status := googleStatusOf[wanted.partstat]
			if status != "" && wanted.partstat != was.partstat {
				entry["responseStatus"] = status
				changed = true
				if comment != "" {
					entry["comment"] = comment
				} else {
					delete(entry, "comment")
				}
			} else if comment != "" && wanted.partstat == "DECLINED" {
				existingComment, _ := entry["comment"].(string)
				if existingComment != comment {
					if status != "" {
						entry["responseStatus"] = status
					}
					entry["comment"] = comment
					changed = true
				}
			}
		}
		out = append(out, entry)
	}
	for _, a := range local {
		if seen[a.key] {
			continue
		}
		seen[a.key] = true
		changed = true
		entry := map[string]any{"email": a.email}
		if name := strings.TrimSpace(a.name); name != "" {
			entry["displayName"] = name
		}
		if a.optional {
			entry["optional"] = true
		}
		if status := googleStatusOf[a.partstat]; a.key == accountKey && status != "" {
			entry["responseStatus"] = status
			if comment != "" {
				entry["comment"] = comment
			}
		}
		out = append(out, entry)
	}
	return out, changed
}

func copyMap(m map[string]any) map[string]any {
	out := make(map[string]any, len(m))
	for k, v := range m {
		out[k] = v
	}
	return out
}

// googleSelfPartstatOnly reports whether local differs from base only in the
// synced account's own participation status or comment (no added/removed
// attendees or role changes). Google Calendar allows non-organizer guests to
// PATCH only attendees on a single occurrence and rejects start/end or
// organizer-only fields.
func googleSelfPartstatOnly(base, local []googlePlanAttendee, raw []map[string]any, account, comment string) bool {
	if len(base) != len(local) {
		return false
	}
	selfKeys := map[string]bool{}
	if validAddress(account) {
		selfKeys[calendar.AttendeeKey(account)] = true
	}
	for _, entry := range raw {
		if self, _ := entry["self"].(bool); self {
			if email, _ := entry["email"].(string); validAddress(email) {
				selfKeys[calendar.AttendeeKey(email)] = true
			}
		}
	}
	before := make(map[string]googlePlanAttendee, len(base))
	for _, a := range base {
		before[a.key] = a
	}
	selfChanged := false
	hasSelf := false
	for _, a := range local {
		was, ok := before[a.key]
		if !ok || a.optional != was.optional {
			return false
		}
		if selfKeys[a.key] {
			hasSelf = true
			if a.partstat != was.partstat {
				selfChanged = true
			}
		}
	}
	return selfChanged || (hasSelf && strings.TrimSpace(comment) != "")
}

func googleTimeBody(t GoogleTime) map[string]any {
	if t.Date != "" {
		return map[string]any{"date": t.Date}
	}
	return map[string]any{"dateTime": t.DateTime, "timeZone": t.TimeZone}
}

func googleRemindersBody(reminders []GoogleReminder) map[string]any {
	overrides := make([]map[string]any, 0, len(reminders))
	for _, r := range reminders {
		overrides = append(overrides, map[string]any{"method": r.Method, "minutes": r.Minutes})
	}
	return map[string]any{"useDefault": false, "overrides": overrides}
}

// googleChanges lists the fields that differ between base, what Google has,
// and local, what Outpost wants. Fields Google cannot store, such as a
// meeting URL, are left out and stay local only.
func googleChanges(base, local googleFields, raw []map[string]any, account, comment string) map[string]any {
	body := map[string]any{}
	if base.summary != local.summary {
		body["summary"] = local.summary
	}
	if base.description != local.description {
		// Unchanged descriptions are never sent, so Google keeps its HTML.
		body["description"] = local.description
	}
	if base.location != local.location {
		body["location"] = local.location
	}
	if base.startKey != local.startKey || base.endKey != local.endKey {
		body["start"], body["end"] = googleTimeBody(local.start), googleTimeBody(local.end)
	}
	if base.transparency != local.transparency {
		body["transparency"] = local.transparency
	}
	if local.status != "" && base.status != local.status {
		body["status"] = local.status
	}
	if base.visibility != local.visibility {
		body["visibility"] = local.visibility
		if local.visibility == "" {
			body["visibility"] = "default"
		}
	}
	if attendees, changed := googleAttendees(raw, base.attendees, local.attendees, account, comment); changed {
		body["attendees"] = attendees
	}
	if !slices.Equal(base.reminders, local.reminders) {
		body["reminders"] = googleRemindersBody(local.reminders)
	}
	return body
}

// googleRecurrence is the recurrence list Google stores for local: its rules
// and every excluded occurrence.
func googleRecurrence(local googleFields) []string {
	lines := slices.Clone(local.rules)
	for _, key := range local.exdateOrder {
		at := local.exdates[key]
		if at.Date != "" {
			lines = append(lines, "EXDATE;VALUE=DATE:"+strings.ReplaceAll(at.Date, "-", ""))
			continue
		}
		when, _ := time.Parse(time.RFC3339, at.DateTime)
		lines = append(lines, "EXDATE:"+when.UTC().Format("20060102T150405Z"))
	}
	return lines
}

// googleFullBody describes a new event.
func googleFullBody(local googleFields, account string) map[string]any {
	empty := googleFields{transparency: "opaque"}
	body := googleChanges(empty, local, nil, account, "")
	body["summary"] = local.summary
	body["start"], body["end"] = googleTimeBody(local.start), googleTimeBody(local.end)
	if _, ok := body["reminders"]; !ok {
		body["reminders"] = googleRemindersBody(nil)
	}
	if body["visibility"] == "default" {
		delete(body, "visibility")
	}
	return body
}

// occurrenceBase is what one occurrence of a series looks like before it is
// changed: the series' fields at the occurrence's original time.
func occurrenceBase(master googleFields, original GoogleTime) googleFields {
	f := master
	f.rules, f.exdates, f.exdateOrder, f.original = nil, nil, nil, &original
	f.start = original
	if at, err := googleInstant(original); err == nil {
		if from, err := googleInstant(master.start); err == nil {
			if to, err := googleInstant(master.end); err == nil {
				f.start = googleTimeAt(at, master.start)
				f.end = googleTimeAt(at.Add(to.Sub(from)), master.end)
			}
		}
	}
	f.startKey, f.endKey = googleTimeKey(f.start), googleTimeKey(f.end)
	return f
}

func googleInstant(t GoogleTime) (time.Time, error) {
	if t.Date != "" {
		return time.Parse(time.DateOnly, t.Date)
	}
	return time.Parse(time.RFC3339, t.DateTime)
}

// PlanGoogleWrite turns a local change to the object at href into Calendar
// API requests against the pieces Outpost last read from Google. Only the
// fields that changed are sent, so everything else Google holds is kept. An
// empty plan means Google already has the change. A change Google cannot
// represent is a RejectedError.
func PlanGoogleWrite(pieces []GoogleEvent, href, local string, deleting bool, defaults []GoogleReminder, account string) ([]GoogleStep, error) {
	return PlanGoogleWriteWithOptions(pieces, href, local, deleting, defaults, account, GoogleWriteOptions{})
}

// PlanGoogleWriteWithOptions is PlanGoogleWrite with optional attendee
// response delivery metadata (such as a guest decline comment).
func PlanGoogleWriteWithOptions(pieces []GoogleEvent, href, local string, deleting bool, defaults []GoogleReminder, account string, opts GoogleWriteOptions) ([]GoogleStep, error) {
	master, instances := googleObjectPieces(pieces, href)
	lone := strings.HasPrefix(href, GoogleInstancePrefix)
	if master != nil && master.Cancelled() {
		master = nil
	}
	if deleting {
		if master == nil {
			return nil, nil // Already gone.
		}
		return []GoogleStep{{Op: GoogleDelete, EventID: master.ID, ETag: master.ETag}}, nil
	}
	want, err := parseGoogleObject(local)
	if err != nil {
		return nil, err
	}
	if master == nil {
		if lone {
			return nil, ErrPrecondition // Google no longer has it.
		}
		return planGoogleInsert(href, want, account), nil
	}
	current := GoogleObjectFor(append([]GoogleEvent{*master}, instances...), href, defaults, account)
	if current == nil {
		return nil, unsupportedGoogle("Outpost cannot read Google's copy of this event.")
	}
	have, err := parseGoogleObject(current.Data)
	if err != nil {
		return nil, err
	}
	if lone && (len(want.overrides) > 0 || (master.Instance() && !slices.Equal(have.master.rules, want.master.rules))) {
		return nil, unsupportedGoogle("this occurrence belongs to a series Outpost cannot see.")
	}

	var steps []GoogleStep
	occOptsByKey := map[string]GoogleOccurrenceWriteOptions{}
	for rid, occOpt := range opts.OccurrenceOptions {
		if key := googleOccurrenceKeyFromRecurrenceID(rid); key != "" {
			occOptsByKey[key] = occOpt
		}
	}
	// Determine whether this write changes a specific override's partstat without
	// changing the master's partstat (e.g., single-occurrence decline). When so,
	// apply AttendeeComment only to the override(s) whose partstat changed (or
	// the explicitly targeted opts.RecurrenceID) so unrelated sibling overrides
	// and the master are never tagged with the note.
	masterComment := opts.AttendeeComment
	if len(occOptsByKey) > 0 {
		masterComment = ""
	}
	overrideChangedKeys := map[string]bool{}
	if len(want.order) > 0 && opts.AttendeeComment != "" && len(occOptsByKey) == 0 {
		if targetKey := googleOccurrenceKeyFromRecurrenceID(opts.RecurrenceID); targetKey != "" {
			if _, ok := want.overrides[targetKey]; ok {
				overrideChangedKeys[targetKey] = true
				masterComment = ""
			}
		}
		if len(overrideChangedKeys) == 0 {
			if _, masterAttendeeChanged := googleAttendees(googleRawAttendees(master), have.master.attendees, want.master.attendees, account, ""); !masterAttendeeChanged {
				for _, key := range want.order {
					wanted := want.overrides[key]
					if _, excluded := want.master.exdates[key]; excluded {
						continue
					}
					var baseOverride googleFields
					var rawOverride []map[string]any
					if had, ok := have.overrides[key]; ok {
						baseOverride = had
						rawOverride = googleRawAttendees(ptr(byOccurrenceForKey(instances, key)))
					} else {
						baseOverride = occurrenceBase(*have.master, *wanted.original)
						rawOverride = googleRawAttendees(master)
					}
					if _, ovChanged := googleAttendees(rawOverride, baseOverride.attendees, wanted.attendees, account, ""); ovChanged {
						overrideChangedKeys[key] = true
					}
				}
				if len(overrideChangedKeys) > 0 {
					masterComment = ""
				}
			}
		}
	}
	body := googleChanges(*have.master, *want.master, googleRawAttendees(master), account, masterComment)
	// Occurrences Google excludes through the series itself, as opposed to
	// cancelled instances.
	ruleExdates := map[string]bool{}
	for _, line := range master.Recurrence {
		if prefix, _, _ := strings.Cut(strings.ToUpper(line), ":"); strings.HasPrefix(prefix, "EXDATE") {
			if parsed, err := parseGoogleObject("BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nDTSTART:20000101T000000Z\r\n" + line + "\r\nEND:VEVENT\r\nEND:VCALENDAR\r\n"); err == nil {
				for key := range parsed.master.exdates {
					ruleExdates[key] = true
				}
			}
		}
	}
	rulesChanged := !slices.Equal(have.master.rules, want.master.rules)
	for key := range have.master.exdates {
		if _, kept := want.master.exdates[key]; !kept && ruleExdates[key] {
			rulesChanged = true
		}
	}
	if rulesChanged {
		body["recurrence"] = googleRecurrence(*want.master)
	}
	if len(body) > 0 {
		steps = append(steps, GoogleStep{Op: GooglePatch, EventID: master.ID, ETag: master.ETag, Body: body})
	}

	byOccurrence := map[string]GoogleEvent{}
	for _, instance := range instances {
		byOccurrence[googleOccurrence(*instance.OriginalStartTime)] = instance
	}
	instanceStep := func(op, key string, original GoogleTime, body map[string]any) GoogleStep {
		if piece, ok := byOccurrence[key]; ok {
			return GoogleStep{Op: op, EventID: piece.ID, ETag: piece.ETag, Body: body}
		}
		return GoogleStep{Op: op, Series: master.ID, Original: &original, Body: body}
	}
	// Newly excluded occurrences: cancel them.
	for _, key := range want.master.exdateOrder {
		if _, had := have.master.exdates[key]; had {
			continue
		}
		if piece, ok := byOccurrence[key]; ok && piece.Cancelled() {
			continue
		}
		steps = append(steps, instanceStep(GoogleDelete, key, want.master.exdates[key], nil))
	}
	// Occurrences no longer excluded: bring cancelled instances back.
	for _, key := range have.master.exdateOrder {
		if _, kept := want.master.exdates[key]; kept || ruleExdates[key] {
			continue
		}
		if _, changed := want.overrides[key]; changed {
			continue // Restored below with its changes.
		}
		if rulesChanged {
			continue
		}
		piece, ok := byOccurrence[key]
		if !ok {
			return nil, unsupportedGoogle("Outpost cannot restore this occurrence.")
		}
		steps = append(steps, GoogleStep{Op: GooglePatch, EventID: piece.ID, ETag: piece.ETag, Body: map[string]any{"status": "confirmed"}})
	}
	// Changed occurrences.
	for _, key := range want.order {
		wanted := want.overrides[key]
		if _, excluded := want.master.exdates[key]; excluded {
			continue
		}
		ovComment := opts.AttendeeComment
		var ovSuppress *bool
		if occOpt, hasOcc := occOptsByKey[key]; hasOcc {
			ovComment = occOpt.AttendeeComment
			ovSuppress = occOpt.SuppressUpdates
		} else if len(occOptsByKey) > 0 || (len(overrideChangedKeys) > 0 && !overrideChangedKeys[key]) {
			ovComment = ""
		}
		if had, ok := have.overrides[key]; ok {
			if body := googleChanges(had, wanted, googleRawAttendees(ptr(byOccurrence[key])), account, ovComment); len(body) > 0 {
				step := instanceStep(GooglePatch, key, *wanted.original, body)
				step.SuppressUpdates = ovSuppress
				steps = append(steps, step)
			}
			continue
		}
		base := occurrenceBase(*have.master, *wanted.original)
		rawAttendees := googleRawAttendees(master)
		body := googleChanges(base, wanted, rawAttendees, account, ovComment)
		restoring := false
		if piece, ok := byOccurrence[key]; ok && piece.Cancelled() {
			restoring = true
		}
		if restoring || len(body) != 1 || body["attendees"] == nil || !googleSelfPartstatOnly(base.attendees, wanted.attendees, rawAttendees, account, ovComment) {
			body["start"], body["end"] = googleTimeBody(wanted.start), googleTimeBody(wanted.end)
		}
		if restoring {
			body["status"] = "confirmed"
		}
		step := instanceStep(GooglePatch, key, *wanted.original, body)
		step.SuppressUpdates = ovSuppress
		steps = append(steps, step)
	}
	// Occurrence changes the local copy dropped without excluding them.
	for _, key := range have.order {
		if _, ok := want.overrides[key]; ok {
			continue
		}
		if _, excluded := want.master.exdates[key]; excluded || rulesChanged {
			continue
		}
		return nil, unsupportedGoogle("Google Calendar cannot undo a change to one occurrence. Edit that occurrence instead.")
	}
	return steps, nil
}

func byOccurrenceForKey(instances []GoogleEvent, key string) GoogleEvent {
	for _, inst := range instances {
		if inst.OriginalStartTime != nil && googleOccurrence(*inst.OriginalStartTime) == key {
			return inst
		}
	}
	return GoogleEvent{}
}

func googleOccurrenceKeyFromRecurrenceID(recurrenceID string) string {
	rid := strings.TrimSpace(recurrenceID)
	if rid == "" {
		return ""
	}
	if len(rid) == 10 && rid[4] == '-' && rid[7] == '-' {
		return "D" + strings.ReplaceAll(rid, "-", "")
	}
	if at, err := time.Parse(time.RFC3339, rid); err == nil {
		return "T" + strconv.FormatInt(at.Unix(), 10)
	}
	return ""
}

func ptr[T any](v T) *T { return &v }

func planGoogleInsert(uid string, want googleObject, account string) []GoogleStep {
	body := googleFullBody(*want.master, account)
	body["iCalUID"] = uid
	if lines := googleRecurrence(*want.master); len(lines) > 0 {
		body["recurrence"] = lines
	}
	steps := []GoogleStep{{Op: GoogleInsert, Body: body}}
	for _, key := range want.order {
		wanted := want.overrides[key]
		if _, excluded := want.master.exdates[key]; excluded {
			continue
		}
		base := occurrenceBase(*want.master, *wanted.original)
		change := googleChanges(base, wanted, nil, account, "")
		change["start"], change["end"] = googleTimeBody(wanted.start), googleTimeBody(wanted.end)
		steps = append(steps, GoogleStep{Op: GooglePatch, Original: wanted.original, Body: change})
	}
	return steps
}

// ApplyGoogleSteps sends a plan in order. It returns the pieces as Google
// left them and whether any request changed Google, also when a later step
// failed.
func (c *GoogleClient) ApplyGoogleSteps(ctx context.Context, calendarHref string, pieces []GoogleEvent, steps []GoogleStep) ([]GoogleEvent, bool, error) {
	return c.ApplyGoogleStepsWithOptions(ctx, calendarHref, pieces, steps, GoogleWriteOptions{})
}

// ApplyGoogleStepsWithOptions is ApplyGoogleSteps with optional delivery flags
// such as SuppressUpdates (sendUpdates=none).
func (c *GoogleClient) ApplyGoogleStepsWithOptions(ctx context.Context, calendarHref string, pieces []GoogleEvent, steps []GoogleStep, opts GoogleWriteOptions) ([]GoogleEvent, bool, error) {
	byID := make(map[string]GoogleEvent, len(pieces))
	for _, piece := range pieces {
		byID[piece.ID] = piece
	}
	result := func() []GoogleEvent {
		out := make([]GoogleEvent, 0, len(byID))
		for _, piece := range byID {
			out = append(out, piece)
		}
		slices.SortFunc(out, func(a, b GoogleEvent) int { return strings.Compare(a.ID, b.ID) })
		return out
	}
	inserted, progress := "", false
	for _, step := range steps {
		id, etag := step.EventID, step.ETag
		var found *GoogleEvent
		if id == "" && step.Op != GoogleInsert {
			series := step.Series
			if series == "" {
				series = inserted
			}
			if series == "" || step.Original == nil {
				return result(), progress, errors.New("Outpost planned a change to an unknown occurrence.")
			}
			instance, err := c.Instance(ctx, calendarHref, series, *step.Original)
			if err != nil {
				return result(), progress, err
			}
			if instance == nil || (step.Op == GoogleDelete && instance.Cancelled()) {
				continue // The series has no such occurrence.
			}
			id, etag, found = instance.ID, instance.ETag, instance
		}
		stepSuppress := opts.SuppressUpdates
		if step.SuppressUpdates != nil {
			stepSuppress = *step.SuppressUpdates
		}
		switch step.Op {
		case GoogleInsert:
			event, err := c.insertEvent(ctx, calendarHref, step.Body, stepSuppress)
			if errors.Is(err, ErrPrecondition) {
				event, err = c.restoreCancelled(ctx, calendarHref, step.Body, err, stepSuppress)
			}
			if err != nil {
				return result(), progress, err
			}
			inserted, byID[event.ID] = event.ID, event
		case GooglePatch:
			event, err := c.patchEvent(ctx, calendarHref, id, etag, step.Body, stepSuppress)
			if err != nil {
				return result(), progress, err
			}
			if previous, ok := byID[event.ID]; ok && event.ICalUID == "" {
				event.ICalUID = previous.ICalUID
			}
			byID[event.ID] = event
		case GoogleDelete:
			if err := c.deleteEvent(ctx, calendarHref, id, etag, stepSuppress); err != nil {
				return result(), progress, err
			}
			if piece, ok := byID[id]; ok && !piece.Instance() {
				for other, event := range byID {
					if other == id || event.RecurringEventID == id {
						delete(byID, other)
					}
				}
				break
			}
			// A cancelled occurrence stays as the series' exclusion.
			piece, ok := byID[id]
			if !ok && found == nil {
				break
			}
			if !ok {
				piece = *found
			}
			piece.Status, piece.ETag = "cancelled", ""
			piece.Raw = nil
			byID[id] = piece
		}
		progress = true
	}
	return result(), progress, nil
}

// restoreCancelled brings back the deleted event that keeps the iCalUID of
// an insert. Google keeps a deleted event as cancelled and refuses a new one
// with its iCalUID, so putting a deleted event back, as an import or a move
// does, patches the cancelled one with the whole event. A series whose
// occurrences were cancelled one by one is not restored, since those
// cancellations would come back with it; refused is then returned as is.
func (c *GoogleClient) restoreCancelled(ctx context.Context, calendarHref string, body map[string]any, refused error, suppressUpdates bool) (GoogleEvent, error) {
	uid, _ := body["iCalUID"].(string)
	if uid == "" {
		return GoogleEvent{}, refused
	}
	events, err := c.EventsByUID(ctx, calendarHref, uid)
	if err != nil {
		return GoogleEvent{}, err
	}
	var cancelled *GoogleEvent
	for i, event := range events {
		switch {
		case event.Instance():
			return GoogleEvent{}, refused
		case event.Cancelled():
			cancelled = &events[i]
		default:
			return GoogleEvent{}, refused // Google has a live event with this iCalUID.
		}
	}
	if cancelled == nil {
		return GoogleEvent{}, refused
	}
	restore := maps.Clone(body)
	delete(restore, "iCalUID")
	restore["status"] = "confirmed"
	event, err := c.patchEvent(ctx, calendarHref, cancelled.ID, cancelled.ETag, restore, suppressUpdates)
	if err == nil && event.ICalUID == "" {
		event.ICalUID = uid
	}
	return event, err
}
