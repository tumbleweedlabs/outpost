package calendar

import (
	"errors"
	"net/mail"
	"net/url"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/emersion/go-ical"
)

// Fields is a partial edit. An empty value clears an optional field.
type Fields struct {
	Summary       *string         `json:"summary,omitempty" maxLength:"255"`
	Start         *string         `json:"start,omitempty" doc:"Start date or local wall time."`
	End           *string         `json:"end,omitempty" doc:"Exclusive end date or local wall time. Empty clears the explicit end and duration."`
	Timezone      *string         `json:"timezone,omitempty" doc:"IANA time zone for timed events. Empty means floating time."`
	Location      *string         `json:"location,omitempty"`
	URL           *string         `json:"url,omitempty" doc:"HTTP or HTTPS event URL (generic link, separate from conference_url)."`
	ConferenceURL *string         `json:"conference_url,omitempty" doc:"HTTP or HTTPS video meeting link stored as RFC 7986 CONFERENCE."`
	Description   *string         `json:"description,omitempty"`
	Availability  *string         `json:"availability,omitempty" enum:"busy,free"`
	Recurrence    *RecurrenceRule `json:"recurrence,omitempty" doc:"Replace the recurrence schedule, including additional dates and exceptions. Omit to keep the existing pattern."`
	AlarmOffsets  []AlarmOffset   `json:"alarm_offsets,omitempty" doc:"Replace editable start-relative display alarms. Omit to preserve all alarms. An empty array removes editable alarms only. Series edits preserve alarms on detached occurrences."`
	Attendees     []string        `json:"attendees,omitempty" doc:"Attendee email addresses. An empty list removes email attendees."`
}

func (f Fields) empty() bool {
	return f.Summary == nil && f.Start == nil && f.End == nil && f.Timezone == nil &&
		f.Location == nil && f.URL == nil && f.ConferenceURL == nil && f.Description == nil && f.Availability == nil && f.Attendees == nil && f.Recurrence == nil && f.AlarmOffsets == nil
}

// Details exposes the editable fields without replacing the Agenda projections.
type Details struct {
	WallStart     string        `json:"wall_start"`
	WallEnd       string        `json:"wall_end,omitempty" doc:"Exclusive source wall time, empty when no timed end is projected."`
	Timezone      string        `json:"timezone,omitempty"`
	EndTimezone   string        `json:"end_timezone,omitempty"`
	Location      string        `json:"location,omitempty"`
	URL           string        `json:"url,omitempty"`
	ConferenceURL string        `json:"conference_url,omitempty" doc:"HTTP or HTTPS meeting URL from CONFERENCE or X-GOOGLE-CONFERENCE."`
	Description   string        `json:"description,omitempty"`
	Availability  string        `json:"availability" enum:"busy,free"`
	Organizer     string        `json:"organizer,omitempty" doc:"Organizer email address, empty when the event names none."`
	Attendees     []string      `json:"attendees"`
	AlarmOffsets  []AlarmOffset `json:"alarm_offsets"`
	OtherAlarms   int           `json:"other_alarms" doc:"Number of native alarms whose offsets the editor does not change."`
}

func propertyZone(prop *ical.Prop) string {
	if prop.ValueType() == ical.ValueDate {
		return ""
	}
	if strings.HasSuffix(prop.Value, "Z") {
		return "UTC"
	}
	return prop.Params.Get(ical.ParamTimezoneID)
}

func wallValue(prop *ical.Prop) string {
	layout, output := "20060102T150405", time.DateTime
	if prop.ValueType() == ical.ValueDate {
		layout, output = "20060102", time.DateOnly
	}
	wall, _ := time.Parse(layout, strings.TrimSuffix(prop.Value, "Z"))
	return strings.Replace(wall.Format(output), " ", "T", 1)
}

func eventDetails(event ical.Event) Details {
	location, _ := event.Props.Text(ical.PropLocation)
	description, _ := event.Props.Text(ical.PropDescription)
	d := Details{
		Location: location, Description: description, Availability: "busy", Attendees: []string{},
	}
	d.AlarmOffsets, d.OtherAlarms = projectAlarmOffsets(event)
	if prop := event.Props.Get(ical.PropURL); prop != nil {
		d.URL = prop.Value
	}
	d.ConferenceURL = conferenceURL(event)
	if prop := event.Props.Get(ical.PropTransparency); prop != nil && strings.EqualFold(prop.Value, "TRANSPARENT") {
		d.Availability = "free"
	}
	if prop := event.Props.Get(ical.PropOrganizer); prop != nil {
		if address, ok := attendeeEmail(prop.Value); ok {
			d.Organizer = address
		}
	}
	for _, prop := range event.Props.Values(ical.PropAttendee) {
		if address, ok := attendeeEmail(prop.Value); ok {
			d.Attendees = append(d.Attendees, address)
		}
	}
	return d
}

// conferenceURL returns the best HTTP(S) meeting URL from CONFERENCE (RFC 7986)
// or X-GOOGLE-CONFERENCE properties, preferring video conferences first.
// CONFERENCE entries explicitly marked as non-call features (such as CHAT, FEED,
// MODERATOR, PHONE, or SCREEN without VIDEO/AUDIO) are skipped.
func conferenceURL(event ical.Event) string {
	var video, audio, unfeatured string
	for _, prop := range event.Props.Values("CONFERENCE") {
		href := httpConferenceURL(prop.Value)
		if href == "" {
			continue
		}
		if conferenceHasFeature(prop.Params, "VIDEO") {
			if video == "" {
				video = href
			}
			continue
		}
		if conferenceHasFeature(prop.Params, "AUDIO") {
			if audio == "" {
				audio = href
			}
			continue
		}
		if len(prop.Params.Values("FEATURE")) == 0 && unfeatured == "" {
			unfeatured = href
		}
	}
	if video != "" {
		return video
	}
	for _, prop := range event.Props.Values("X-GOOGLE-CONFERENCE") {
		if href := httpConferenceURL(prop.Value); href != "" {
			return href
		}
	}
	if audio != "" {
		return audio
	}
	return unfeatured
}

func conferenceHasFeature(params ical.Params, feature string) bool {
	for _, raw := range params.Values("FEATURE") {
		for _, part := range strings.Split(raw, ",") {
			if strings.EqualFold(strings.TrimSpace(part), feature) {
				return true
			}
		}
	}
	return false
}

// CleanConferenceURL validates and returns a trimmed HTTP or HTTPS meeting URL
// without embedded credentials or control characters, or empty when invalid.
func CleanConferenceURL(raw string) string {
	return httpConferenceURL(raw)
}

func httpConferenceURL(raw string) string {
	value := strings.TrimSpace(raw)
	if value == "" || strings.ContainsAny(value, "\r\n\t ") {
		return ""
	}
	for _, r := range value {
		if r < 0x20 || r == 0x7f {
			return ""
		}
	}
	uri, err := url.Parse(value)
	if err != nil || (uri.Scheme != "https" && uri.Scheme != "http") || uri.User != nil {
		return ""
	}
	host := uri.Hostname()
	if host == "" || host == "." || host == ".." {
		return ""
	}
	return value
}

func isEditableConferenceLine(line string, delimiter int) bool {
	features := headerParamValues(line[:delimiter], "FEATURE")
	hasAudio := false
	for _, feature := range features {
		if strings.EqualFold(feature, "VIDEO") {
			return true
		}
		if strings.EqualFold(feature, "AUDIO") {
			hasAudio = true
		}
	}
	return (len(features) == 0 || hasAudio) && httpConferenceURL(line[delimiter+1:]) != ""
}

func headerParamValues(header, param string) []string {
	start := strings.IndexByte(header, ';')
	if start < 0 {
		return nil
	}
	var values []string
	quoted := false
	for end := start + 1; end <= len(header); end++ {
		if end < len(header) {
			if header[end] == '"' {
				quoted = !quoted
			}
			if quoted || header[end] != ';' {
				continue
			}
		}
		name, rawVal, ok := strings.Cut(header[start+1:end], "=")
		if ok && strings.EqualFold(strings.TrimSpace(name), param) {
			values = append(values, splitParamValues(rawVal)...)
		}
		start = end
	}
	return values
}

func splitParamValues(raw string) []string {
	var out []string
	quoted := false
	start := 0
	for i := 0; i <= len(raw); i++ {
		if i < len(raw) {
			if raw[i] == '"' {
				quoted = !quoted
			}
			if quoted || raw[i] != ',' {
				continue
			}
		}
		part := strings.TrimSpace(raw[start:i])
		if len(part) >= 2 && part[0] == '"' && part[len(part)-1] == '"' {
			part = part[1 : len(part)-1]
		}
		for _, token := range strings.Split(part, ",") {
			if trimmed := strings.TrimSpace(token); trimmed != "" {
				out = append(out, trimmed)
			}
		}
		start = i + 1
	}
	return out
}

func projectDetails(event ical.Event, start *ical.Prop, startValue, endValue, endZone string) Details {
	d := eventDetails(event)
	d.WallStart, d.Timezone, d.EndTimezone = wallValue(start), propertyZone(start), propertyZone(start)
	if endValue == startValue && (endZone == "" || endZone == d.Timezone) {
		return d
	}
	if end := event.Props.Get(ical.PropDateTimeEnd); end != nil {
		if value, _, err := projectDateTime(end); err == nil && value == endValue {
			d.WallEnd, d.EndTimezone = wallValue(end), propertyZone(end)
			return d
		}
	}
	if event.Props.Get(ical.PropDuration) == nil {
		return d
	}
	d.WallEnd = endValue
	if instant, err := time.Parse(time.RFC3339, endValue); err == nil {
		if loc, err := time.LoadLocation(d.EndTimezone); err == nil {
			d.WallEnd = instant.In(loc).Format("2006-01-02T15:04:05")
		}
	}
	return d
}

type contentEdit struct {
	lines []string
	// keep applies to existing content only, before adding new lines.
	keep func(string) bool
	// keepLine applies to the full unfolded content line (header and value) when set.
	keepLine func(line string, delimiter int) bool
	// keepHeader retains the original property's name and parameters.
	keepHeader bool
	// removeAltRep discards an alternate representation of the edited text.
	removeAltRep bool
}

func patch(event ical.Event, current Payload, fields Fields, raw string) (Payload, error) {
	edits := map[string]contentEdit{}
	for _, field := range []struct {
		name  string
		value *string
	}{{ical.PropSummary, fields.Summary}, {ical.PropLocation, fields.Location}, {ical.PropDescription, fields.Description}} {
		if field.value == nil {
			continue
		}
		value := *field.value
		if field.name == ical.PropSummary {
			value = strings.TrimSpace(value)
			if value == "" {
				return Payload{}, errors.New("invalid event summary")
			}
		}
		value = strings.ReplaceAll(value, "\r\n", "\n")
		if strings.ContainsAny(value, "\r\x00") {
			return Payload{}, errors.New("invalid event text")
		}
		edit := contentEdit{keepHeader: true, removeAltRep: field.name == ical.PropDescription || field.name == ical.PropLocation}
		if value != "" {
			prop := ical.NewProp(field.name)
			prop.SetText(value)
			edit.lines = []string{prop.Value}
		}
		edits[field.name] = edit
	}
	if fields.Description != nil {
		edits["X-ALT-DESC"] = contentEdit{}
	}
	if fields.URL != nil {
		value := strings.TrimSpace(*fields.URL)
		if value == "" {
			edits[ical.PropURL] = contentEdit{}
		} else {
			uri, err := url.Parse(value)
			if err != nil || (uri.Scheme != "https" && uri.Scheme != "http") || uri.Hostname() == "" || uri.User != nil {
				return Payload{}, errors.New("enter an HTTP or HTTPS URL")
			}
			edits[ical.PropURL] = contentEdit{lines: []string{"URL:" + value}}
		}
	}
	if fields.ConferenceURL != nil {
		value := strings.TrimSpace(*fields.ConferenceURL)
		edit := contentEdit{
			keepLine: func(line string, delimiter int) bool {
				return !isEditableConferenceLine(line, delimiter)
			},
		}
		if value != "" {
			cleaned := httpConferenceURL(value)
			if cleaned == "" {
				return Payload{}, errors.New("enter an HTTP or HTTPS video meeting link")
			}
			edit.lines = []string{"CONFERENCE;VALUE=URI;FEATURE=VIDEO:" + cleaned}
		}
		edits["CONFERENCE"] = edit
		edits["X-GOOGLE-CONFERENCE"] = contentEdit{}
	}
	if fields.Availability != nil {
		transparency := "OPAQUE"
		switch *fields.Availability {
		case "free":
			transparency = "TRANSPARENT"
		case "busy":
		default:
			return Payload{}, errors.New("availability must be busy or free")
		}
		edits[ical.PropTransparency] = contentEdit{lines: []string{"TRANSP:" + transparency}}
	}
	if fields.Attendees != nil {
		edit, err := editAttendees(event, fields.Attendees)
		if err != nil {
			return Payload{}, err
		}
		edits[ical.PropAttendee] = edit
	}
	if err := editTiming(event, current.Details, fields, edits); err != nil {
		return Payload{}, err
	}
	cal, master, edited, err := decode(applyContentEdits(event, raw, edits))
	if err != nil {
		return Payload{}, err
	}
	if fields.AlarmOffsets != nil {
		editedRaw, err := editAlarmOffsets(edited.Raw, master, fields.AlarmOffsets)
		if err != nil {
			return Payload{}, err
		}
		cal, master, edited, err = decode(editedRaw)
		if err != nil {
			return Payload{}, err
		}
	}
	timingChanged := fields.Start != nil || fields.Timezone != nil
	rule := fields.Recurrence
	if rule == nil && current.Recurring && timingChanged {
		if current.Recurrence == nil {
			// An advanced series can have exceptions tied to the original
			// start. Changing it requires an explicit schedule replacement.
			return Payload{}, errors.New("replace the recurrence schedule before changing its start or time zone")
		}
		rule = current.Recurrence
	}
	if rule != nil {
		editedRaw, err := replaceRecurrence(cal, master, edited.Raw, *rule)
		if err != nil {
			return Payload{}, err
		}
		cal, _, edited, err = decode(editedRaw)
		if err != nil {
			return Payload{}, err
		}
	}
	if timingChanged || fields.End != nil || fields.Recurrence != nil {
		edited.Raw = includeEditorTimezones(cal, edited)
	}
	return edited, nil
}

func attendeeEmail(value string) (string, bool) {
	if len(value) < len("mailto:") || !strings.EqualFold(value[:len("mailto:")], "mailto:") {
		return "", false
	}
	address, err := url.PathUnescape(value[len("mailto:"):])
	return address, err == nil && ValidAttendee(address)
}

// ValidAttendee reports whether value is a bare email address that can be
// written as an ATTENDEE mailto URI.
func ValidAttendee(value string) bool {
	address, err := mail.ParseAddress(value)
	return err == nil && address.Address == value && !strings.ContainsAny(value, "\r\n,;")
}

// AttendeeKey identifies the same attendee address across domain case.
func AttendeeKey(address string) string {
	// The domain is case-insensitive. The mailbox local part may be distinct.
	at := strings.LastIndexByte(address, '@') + 1
	return address[:at] + strings.ToLower(address[at:])
}

func editAttendees(event ical.Event, addresses []string) (contentEdit, error) {
	existing := make(map[string]bool)
	for _, prop := range event.Props.Values(ical.PropAttendee) {
		if address, ok := attendeeEmail(prop.Value); ok {
			existing[AttendeeKey(address)] = true
		}
	}
	wanted := make(map[string]bool)
	edit := contentEdit{keep: func(value string) bool {
		address, ok := attendeeEmail(value)
		return !ok || wanted[AttendeeKey(address)]
	}}
	for _, address := range addresses {
		address = strings.TrimSpace(address)
		if !ValidAttendee(address) {
			return contentEdit{}, errors.New("enter valid attendee email addresses")
		}
		key := AttendeeKey(address)
		if !wanted[key] && !existing[key] {
			uri := url.URL{Scheme: "mailto", Opaque: strings.ReplaceAll(url.PathEscape(address), "%40", "@")}
			edit.lines = append(edit.lines, "ATTENDEE:"+uri.String())
		}
		wanted[key] = true
	}
	return edit, nil
}

// applyContentEdits splices only changed top-level VEVENT properties. All
// other physical lines, including folds, parameters and nested alarms, survive.
func applyContentEdits(event ical.Event, raw string, edits map[string]contentEdit) string {
	return applyEventContentEdits(event, raw, edits, true)
}

func applyEventContentEdits(event ical.Event, raw string, edits map[string]contentEdit, masterOnly bool) string {
	remaining := make(map[string][]string, len(edits))
	names := make([]string, 0, len(edits))
	for name, edit := range edits {
		names = append(names, name)
		remaining[name] = edit.lines
	}
	slices.Sort(names)
	return rewriteEventLines(raw, masterOnly, func(out *strings.Builder, line, name string, delimiter int) bool {
		if name == "BEGIN" || name == "END" {
			// New properties must precede any nested components, such as VALARM.
			for _, field := range names {
				if edits[field].keep == nil && edits[field].keepLine == nil && event.Props.Get(field) != nil {
					continue
				}
				for _, value := range remaining[field] {
					if edits[field].keepHeader {
						value = field + ":" + value
					}
					writeContentLine(out, value)
				}
				delete(remaining, field)
			}
			return false
		}
		edit, ok := edits[name]
		if !ok || (edit.keep != nil && edit.keep(line[delimiter+1:])) || (edit.keepLine != nil && edit.keepLine(line, delimiter)) {
			return false
		}
		if edit.keep == nil && edit.keepLine == nil {
			for _, value := range remaining[name] {
				if edit.keepHeader {
					header := line[:delimiter]
					if edit.removeAltRep {
						header = withoutAlternateRepresentation(header)
					}
					value = header + ":" + value
				}
				writeContentLine(out, value)
			}
			delete(remaining, name)
		}
		return true
	})
}

func rewriteEventLines(raw string, masterOnly bool, replace func(out *strings.Builder, line, name string, delimiter int) bool) string {
	var out strings.Builder
	depth, inEvent := 0, false
	exceptions := map[int]int{}
	if masterOnly {
		exceptions = exceptionComponents(raw)
	}
	walkCalendarLines(raw, func(line string, start, end int) {
		upper := strings.ToUpper(line)
		if inEvent && depth == 2 {
			nameEnd := strings.IndexAny(line, ";:")
			if nameEnd >= 0 && replace(&out, line, strings.ToUpper(line[:nameEnd]), propertyDelimiter(line, nameEnd)) {
				return
			}
		}
		switch {
		case strings.HasPrefix(upper, "BEGIN:"):
			inEvent = inEvent || (upper == "BEGIN:VEVENT" && depth == 1 && exceptions[start] == 0)
			depth++
		case strings.HasPrefix(upper, "END:"):
			depth--
			if depth == 1 {
				inEvent = false
			}
		}
		out.WriteString(raw[start:end])
	})
	return out.String()
}

func walkCalendarLines(raw string, visit func(line string, start, end int)) {
	lines := strings.SplitAfter(raw, "\n")
	offset := 0
	for i := 0; i < len(lines); {
		j := i + 1
		line := strings.TrimRight(lines[i], "\r\n")
		start := offset
		offset += len(lines[i])
		if j < len(lines) && (strings.HasPrefix(lines[j], " ") || strings.HasPrefix(lines[j], "\t")) {
			var unfolded strings.Builder
			unfolded.WriteString(line)
			for j < len(lines) && (strings.HasPrefix(lines[j], " ") || strings.HasPrefix(lines[j], "\t")) {
				unfolded.WriteString(strings.TrimRight(lines[j][1:], "\r\n"))
				offset += len(lines[j])
				j++
			}
			line = unfolded.String()
		}
		visit(line, start, offset)
		i = j
	}
}

func withoutAlternateRepresentation(header string) string {
	start := strings.IndexByte(header, ';')
	if start < 0 {
		return header
	}
	var out strings.Builder
	out.WriteString(header[:start])
	quoted := false
	for end := start + 1; end <= len(header); end++ {
		if end < len(header) {
			if header[end] == '"' {
				quoted = !quoted
			}
			if quoted || header[end] != ';' {
				continue
			}
		}
		name, _, _ := strings.Cut(header[start+1:end], "=")
		if !strings.EqualFold(name, "ALTREP") {
			out.WriteString(header[start:end])
		}
		start = end
	}
	return out.String()
}

func writeContentLine(out *strings.Builder, line string) {
	width := 75
	for len(line) > width {
		cut := width
		for cut > 0 && !utf8.RuneStart(line[cut]) {
			cut--
		}
		if cut == 0 {
			cut = width
		}
		out.WriteString(line[:cut])
		out.WriteString("\r\n ")
		line = line[cut:]
		width = 74
	}
	out.WriteString(line)
	out.WriteString("\r\n")
}

func propertyDelimiter(line string, start int) int {
	quoted := false
	for i := start; i < len(line); i++ {
		switch line[i] {
		case '"':
			quoted = !quoted
		case ':':
			if !quoted {
				return i
			}
		}
	}
	return len(line) - 1 // The decoder already validated the content line.
}

// Duplicate copies the whole event, including any recurrence exceptions, with a new UID.
func Duplicate(raw, uid string) (Payload, error) {
	clean := StripWireRSVPProps(raw)
	copy := rewriteEventLines(clean, false, func(out *strings.Builder, line, name string, delimiter int) bool {
		if name != ical.PropUID {
			return false
		}
		writeContentLine(out, line[:delimiter+1]+uid)
		return true
	})
	return Inspect(copy)
}
