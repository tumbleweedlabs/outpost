package providersync

import (
	"crypto/sha256"
	"encoding/hex"
	"html"
	"maps"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/tumbleweedlabs/outpost/internal/calendar"
)

// GoogleInstancePrefix marks the object of a modified instance whose series
// master this account cannot see, such as a single invitation to one meeting
// of someone else's series.
const GoogleInstancePrefix = "instance/"

// GoogleObjects maps the stored pieces of one iCalUID to canonical iCalendar
// objects keyed by href. A series becomes one object: its master, a
// RECURRENCE-ID override per modified instance and an EXDATE per cancelled
// one. Instances without a visible master become standalone events. The
// result is deterministic, so its digest doubles as the object's etag.
// defaults are the calendar's default reminders, used by events that ask for
// them. account is the Google account address that email reminders go to;
// without one they are left out, since an email alarm must name its recipient.
func GoogleObjects(items []GoogleEvent, defaults []GoogleReminder, account string) []Object {
	items = slices.Clone(items)
	slices.SortFunc(items, func(a, b GoogleEvent) int { return strings.Compare(a.ID, b.ID) })
	var master *GoogleEvent
	var instances []GoogleEvent
	var extras []GoogleEvent
	for i := range items {
		item := items[i]
		switch {
		case item.Instance():
			instances = append(instances, item)
		case master == nil:
			master = &items[i]
		case !item.Cancelled():
			extras = append(extras, item) // A second master importing the same UID.
		}
	}
	var objects []Object
	add := func(href string, sources []GoogleEvent, recurring bool, events ...string) {
		body := strings.Join(events, "")
		data := "BEGIN:VCALENDAR\r\nVERSION:2.0\r\nPRODID:-//Outpost//Google Calendar//EN\r\n" +
			googleTimezones(body, sources, recurring) + body + "END:VCALENDAR\r\n"
		sum := sha256.Sum256([]byte(data))
		objects = append(objects, Object{Href: href, ETag: `"` + hex.EncodeToString(sum[:16]) + `"`, Data: data})
	}
	if master != nil && master.Cancelled() {
		// Deleting a series deletes its instances.
		instances = nil
	}
	if master != nil && !master.Cancelled() && master.Start != nil {
		zone := master.Start.TimeZone
		var overrides []string
		var exdates []string
		for _, instance := range instances {
			params, value, ok := googleTime(instance.OriginalStartTime, zone)
			if !ok {
				continue
			}
			if instance.Cancelled() {
				exdates = append(exdates, "EXDATE"+params+":"+value)
				continue
			}
			if instance.Start == nil {
				continue
			}
			overrides = append(overrides, googleVEvent(instance, master.ICalUID, defaults, account, "RECURRENCE-ID"+params+":"+value, nil))
		}
		events := append([]string{googleVEvent(*master, master.ICalUID, defaults, account, "", exdates)}, overrides...)
		add(master.ICalUID, append([]GoogleEvent{*master}, instances...), len(master.Recurrence) > 0, events...)
	} else if master == nil || !master.Cancelled() {
		for _, instance := range instances {
			if instance.Cancelled() || instance.Start == nil {
				continue
			}
			add(GoogleInstancePrefix+instance.ID, []GoogleEvent{instance}, false, googleVEvent(instance, instance.ID, defaults, account, "", nil))
		}
	}
	for _, extra := range extras {
		if extra.Start != nil {
			add(GoogleInstancePrefix+extra.ID, []GoogleEvent{extra}, len(extra.Recurrence) > 0, googleVEvent(extra, extra.ID, defaults, account, "", nil))
		}
	}
	return objects
}

// googleTimezones defines every TZID the events use, as RFC 5545 requires,
// with the offsets from the earliest to the latest time in sources. A series
// gets its zone's later transitions too.
func googleTimezones(body string, sources []GoogleEvent, recurring bool) string {
	zones := map[string]bool{}
	for _, line := range strings.Split(strings.ReplaceAll(body, "\r\n ", ""), "\r\n") {
		name, _, _ := strings.Cut(line, ":")
		for _, param := range strings.Split(name, ";")[1:] {
			if zone, ok := strings.CutPrefix(param, "TZID="); ok {
				zones[zone] = true
			}
		}
	}
	if len(zones) == 0 {
		return ""
	}
	var first, last time.Time
	for _, source := range sources {
		for _, t := range []*GoogleTime{source.Start, source.End, source.OriginalStartTime} {
			if t == nil || t.DateTime == "" {
				continue
			}
			if at, err := time.Parse(time.RFC3339, t.DateTime); err == nil {
				if first.IsZero() || at.Before(first) {
					first = at
				}
				if last.IsZero() || at.After(last) {
					last = at
				}
			}
		}
	}
	if first.IsZero() {
		return ""
	}
	var out strings.Builder
	for _, zone := range slices.Sorted(maps.Keys(zones)) {
		out.WriteString(calendar.TimezoneDefinition(zone, first, last, recurring))
	}
	return out.String()
}

var (
	googleHTMLTag   = regexp.MustCompile(`(?i)</?(a|b|br|div|em|i|li|ol|p|span|strong|u|ul)\b[^>]*>`)
	googleHTMLLink  = regexp.MustCompile(`(?is)<a\b[^>]*?\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')[^>]*>(.*?)</a\s*>`)
	googleHTMLBreak = regexp.MustCompile(`(?i)<br\b[^>]*>|</(p|div|li)\s*>`)
	googleHTMLItem  = regexp.MustCompile(`(?i)<li\b[^>]*>`)
	googleAnyTag    = regexp.MustCompile(`<[^>]*>`)
	googleBlankRuns = regexp.MustCompile(`\n{3,}`)
)

// googleDescription turns the HTML Google's web app writes into descriptions
// into plain text: tags removed, breaks and paragraphs as new lines, and each
// link's address kept beside its text. Plain descriptions are unchanged.
func googleDescription(raw string) string {
	if !googleHTMLTag.MatchString(raw) {
		return raw
	}
	text := googleHTMLLink.ReplaceAllStringFunc(raw, func(link string) string {
		parts := googleHTMLLink.FindStringSubmatch(link)
		href := html.UnescapeString(parts[1] + parts[2])
		label := strings.TrimSpace(html.UnescapeString(googleAnyTag.ReplaceAllString(parts[3], "")))
		if label == "" || label == href {
			return href
		}
		return label + " (" + href + ")"
	})
	text = googleHTMLBreak.ReplaceAllString(text, "\n")
	text = googleHTMLItem.ReplaceAllString(text, "- ")
	text = html.UnescapeString(googleAnyTag.ReplaceAllString(text, ""))
	return strings.TrimSpace(googleBlankRuns.ReplaceAllString(text, "\n\n"))
}

// googleTime formats a Google time as iCalendar parameters and value. Timed
// values keep their IANA zone, falling back to the series zone and then UTC.
func googleTime(t *GoogleTime, fallbackZone string) (string, string, bool) {
	if t == nil {
		return "", "", false
	}
	if t.Date != "" {
		day, err := time.Parse(time.DateOnly, t.Date)
		if err != nil {
			return "", "", false
		}
		return ";VALUE=DATE", day.Format("20060102"), true
	}
	at, err := time.Parse(time.RFC3339, t.DateTime)
	if err != nil {
		return "", "", false
	}
	zone := t.TimeZone
	if zone == "" {
		zone = fallbackZone
	}
	if zone != "" && zone != "UTC" && zone != "Local" && validParam(zone) {
		if loc, err := time.LoadLocation(zone); err == nil {
			return ";TZID=" + zone, at.In(loc).Format("20060102T150405"), true
		}
	}
	return "", at.UTC().Format("20060102T150405Z"), true
}

func googleStamp(raw string) string {
	at, err := time.Parse(time.RFC3339, raw)
	if err != nil {
		return ""
	}
	return at.UTC().Format("20060102T150405Z")
}

var googlePartstat = map[string]string{
	"needsAction": "NEEDS-ACTION", "declined": "DECLINED", "tentative": "TENTATIVE", "accepted": "ACCEPTED",
}

func googleVEvent(event GoogleEvent, uid string, defaults []GoogleReminder, account, recurrenceID string, exdates []string) string {
	var out strings.Builder
	line := func(s string) { writeICalLine(&out, s) }
	out.WriteString("BEGIN:VEVENT\r\n")
	line("UID:" + escapeText(uid))
	stamp := googleStamp(event.Updated)
	if stamp == "" {
		stamp = googleStamp(event.Created)
	}
	if stamp == "" {
		stamp = "19700101T000000Z"
	}
	line("DTSTAMP:" + stamp)
	if created := googleStamp(event.Created); created != "" {
		line("CREATED:" + created)
	}
	if modified := googleStamp(event.Updated); modified != "" {
		line("LAST-MODIFIED:" + modified)
	}
	if event.Sequence > 0 {
		line("SEQUENCE:" + strconv.Itoa(event.Sequence))
	}
	if recurrenceID != "" {
		line(recurrenceID)
	}
	if params, value, ok := googleTime(event.Start, ""); ok {
		line("DTSTART" + params + ":" + value)
	}
	startZone := ""
	if event.Start != nil {
		startZone = event.Start.TimeZone
	}
	if params, value, ok := googleTime(event.End, startZone); ok {
		line("DTEND" + params + ":" + value)
	}
	if recurrenceID == "" {
		for _, rule := range event.Recurrence {
			if recurrenceLine(rule) {
				line(rule)
			}
		}
		for _, exdate := range exdates {
			line(exdate)
		}
	}
	line("SUMMARY:" + escapeText(event.Summary))
	if event.Description != "" {
		line("DESCRIPTION:" + escapeText(googleDescription(event.Description)))
	}
	if event.Location != "" {
		line("LOCATION:" + escapeText(event.Location))
	}
	if link := meetingLink(event); link != "" {
		line("URL:" + link)
	}
	switch event.Status {
	case "tentative":
		line("STATUS:TENTATIVE")
	case "confirmed":
		line("STATUS:CONFIRMED")
	}
	if event.Transparency == "transparent" {
		line("TRANSP:TRANSPARENT")
	} else {
		line("TRANSP:OPAQUE")
	}
	switch event.Visibility {
	case "public":
		line("CLASS:PUBLIC")
	case "private":
		line("CLASS:PRIVATE")
	case "confidential":
		line("CLASS:CONFIDENTIAL")
	}
	if event.Organizer != nil && validAddress(event.Organizer.Email) {
		line("ORGANIZER" + commonName(event.Organizer.DisplayName) + ":mailto:" + event.Organizer.Email)
	}
	for _, attendee := range event.Attendees {
		if !validAddress(attendee.Email) {
			continue
		}
		params := commonName(attendee.DisplayName)
		if attendee.Resource {
			params += ";CUTYPE=RESOURCE"
		}
		if attendee.Optional {
			params += ";ROLE=OPT-PARTICIPANT"
		} else {
			params += ";ROLE=REQ-PARTICIPANT"
		}
		if status := googlePartstat[attendee.ResponseStatus]; status != "" {
			params += ";PARTSTAT=" + status
		}
		line("ATTENDEE" + params + ":mailto:" + attendee.Email)
	}
	reminders := defaults
	if event.Reminders != nil && !event.Reminders.UseDefault {
		reminders = event.Reminders.Overrides
	}
	for _, reminder := range reminders {
		email := reminder.Method == "email"
		if reminder.Minutes < 0 || reminder.Minutes > 40320 || email && !validAddress(account) {
			continue
		}
		out.WriteString("BEGIN:VALARM\r\n")
		if email {
			line("ACTION:EMAIL")
			line("SUMMARY:" + escapeText(event.Summary))
			line("ATTENDEE:mailto:" + account)
		} else {
			line("ACTION:DISPLAY")
		}
		line("DESCRIPTION:Reminder")
		line("TRIGGER:-PT" + strconv.Itoa(reminder.Minutes) + "M")
		out.WriteString("END:VALARM\r\n")
	}
	out.WriteString("END:VEVENT\r\n")
	return out.String()
}

// recurrenceLine admits Google's recurrence entries, which are literal
// RRULE, EXRULE, RDATE and EXDATE content lines.
func recurrenceLine(raw string) bool {
	if raw == "" || strings.ContainsAny(raw, "\r\n") || !utf8.ValidString(raw) {
		return false
	}
	name, _, ok := strings.Cut(raw, ":")
	if !ok {
		return false
	}
	name, _, _ = strings.Cut(name, ";")
	switch strings.ToUpper(name) {
	case "RRULE", "EXRULE", "RDATE", "EXDATE":
		return true
	}
	return false
}

func meetingLink(event GoogleEvent) string {
	candidates := []string{event.HangoutLink}
	if event.ConferenceData != nil {
		for _, entry := range event.ConferenceData.EntryPoints {
			if entry.EntryPointType == "video" {
				candidates = append([]string{entry.URI}, candidates...)
			}
		}
	}
	for _, link := range candidates {
		if strings.HasPrefix(link, "https://") && !strings.ContainsAny(link, " \r\n\t\"") {
			return link
		}
	}
	return ""
}

func validAddress(email string) bool {
	return email != "" && strings.Contains(email, "@") && !strings.ContainsAny(email, " \r\n\t\",;:<>")
}

func validParam(value string) bool { return !strings.ContainsAny(value, "\r\n\";:,") }

func commonName(name string) string {
	name = strings.Map(func(r rune) rune {
		if r == '"' || r < 0x20 || r == 0x7f {
			return -1
		}
		return r
	}, strings.TrimSpace(name))
	if name == "" {
		return ""
	}
	return `;CN="` + name + `"`
}

func escapeText(value string) string {
	value = strings.ToValidUTF8(value, "")
	value = strings.ReplaceAll(value, "\r\n", "\n")
	value = strings.Map(func(r rune) rune {
		if (r < 0x20 && r != '\t' && r != '\n' && r != '\r') || r == 0x7f {
			return -1
		}
		return r
	}, value)
	replacer := strings.NewReplacer(`\`, `\\`, ";", `\;`, ",", `\,`, "\n", `\n`, "\r", `\n`)
	return replacer.Replace(value)
}

// writeICalLine folds a content line at 75 octets without splitting UTF-8.
func writeICalLine(out *strings.Builder, line string) {
	for limit := 75; len(line) > limit; limit = 74 {
		cut := limit
		for cut > 0 && !utf8.RuneStart(line[cut]) {
			cut--
		}
		out.WriteString(line[:cut])
		out.WriteString("\r\n ")
		line = line[cut:]
	}
	out.WriteString(line)
	out.WriteString("\r\n")
}
