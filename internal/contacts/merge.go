package contacts

import (
	"encoding/base64"
	"errors"
	"fmt"
	"mime"
	"net/url"
	"slices"
	"strings"
	"time"
	"unicode/utf8"
)

const MaxCardBytes = 5 << 20

var ErrCardTooLarge = errors.New("the merged Contact exceeds 5 MiB")

// CardMerge builds a merged vCard in the survivor's format. Keeping one
// source card at a time bounds memory even for selections with large photos.
type CardMerge struct {
	card       strings.Builder
	end        string
	ending     string
	version    string
	seen       map[string]bool
	groups     map[string]bool
	singletons map[string]bool
	nextGroup  int
}

func NewCardMerge(survivor string) (*CardMerge, error) {
	lines, version, err := mergeCardLines(survivor)
	if err != nil {
		return nil, err
	}
	if len(survivor) > MaxCardBytes {
		return nil, ErrCardTooLarge
	}
	merge := &CardMerge{
		end: lines[len(lines)-1], ending: "\r\n", version: version, nextGroup: 1,
		seen: map[string]bool{}, groups: map[string]bool{}, singletons: map[string]bool{},
	}
	if !strings.HasSuffix(lines[0], merge.ending) {
		merge.ending = "\n"
	}
	merge.card.WriteString(strings.TrimSuffix(survivor, merge.end))
	for _, raw := range lines {
		_, group, _, _ := property(raw)
		merge.groups[group] = true
	}
	for _, bundle := range mergeBundles(lines) {
		for _, line := range bundle {
			if kind := singletonMergeProperty(line.kind); kind != "" {
				merge.singletons[kind] = true
			}
		}
		merge.seen[bundleKey(bundle)] = true
	}
	return merge, nil
}

func (m *CardMerge) Add(source string) error {
	lines, version, err := mergeCardLines(source)
	if err != nil {
		return err
	}
	for _, bundle := range mergeBundles(lines) {
		if err := m.addBundle(bundle, version); err != nil {
			return err
		}
	}
	return nil
}

func (m *CardMerge) Card() string {
	return m.card.String() + m.end
}

type mergeProperty struct {
	raw, group, kind, head, value string
}

func mergeCardLines(card string) ([]string, string, error) {
	if !utf8.ValidString(card) {
		return nil, "", errors.New("canonical vCards must be encoded in UTF-8")
	}
	lines := physicalLines(card)
	if len(lines) < 3 {
		return nil, "", errors.New("invalid canonical vCard")
	}
	_, _, first, begin := property(lines[0])
	_, _, last, end := property(lines[len(lines)-1])
	version := cardVersion(lines)
	if first != "BEGIN" || last != "END" || !strings.EqualFold(begin, "VCARD") || !strings.EqualFold(end, "VCARD") ||
		(version != "3.0" && version != "4.0") {
		return nil, "", errors.New("invalid canonical vCard")
	}
	return lines, version, nil
}

// Grouped properties travel together so a label, ADR companion, or vendor
// extension can never end up attached to the survivor's unrelated property.
func mergeBundles(lines []string) [][]mergeProperty {
	var bundles [][]mergeProperty
	positions := map[string]int{}
	for _, raw := range lines {
		head, group, kind, value := property(raw)
		switch kind {
		case "", "BEGIN", "END", "VERSION", "UID", "FN", "N", "REV", "PRODID", "KIND", "X-ADDRESSBOOKSERVER-KIND":
			continue
		}
		field := mergeProperty{raw: raw, group: group, kind: kind, head: head, value: value}
		if index, ok := positions[group]; ok {
			bundles[index] = append(bundles[index], field)
			continue
		}
		if group != "" {
			positions[group] = len(bundles)
		}
		bundles = append(bundles, []mergeProperty{field})
	}
	return bundles
}

func bundleKey(bundle []mergeProperty) string {
	keys := make([]string, 0, len(bundle))
	for _, line := range bundle {
		kind, value := line.kind, line.value
		switch kind {
		case "BDAY", "ANNIVERSARY", "X-ANNIVERSARY":
			if valueType(line.head) != "text" {
				if date, ok := fullDate(value, "20060102"); ok {
					kind, value = singletonMergeProperty(kind), date
					line.replaceParameters(nil, "VALUE")
				}
			}
		case "EMAIL":
			if at := strings.LastIndexByte(value, '@'); at >= 0 {
				value = value[:at+1] + strings.ToLower(value[at+1:])
			}
		}
		keys = append(keys, kind+mergeParameterKey(line)+":"+value)
	}
	slices.Sort(keys)
	return strings.Join(keys, "\n")
}

func mergeParameterKey(line mergeProperty) string {
	var params, types []string
	for _, part := range splitParameters(line.head)[1:] {
		name, value, _ := strings.Cut(part, "=")
		name = strings.ToUpper(name)
		if name != "TYPE" {
			params = append(params, name+"="+value)
			continue
		}
		for _, label := range strings.Split(value, ",") {
			label = strings.ToLower(strings.Trim(label, ` "`))
			if label != "" && (line.kind != "EMAIL" || label != "internet") {
				types = append(types, label)
			}
		}
	}
	if len(types) > 0 {
		slices.Sort(types)
		params = append(params, "TYPE="+strings.Join(slices.Compact(types), ","))
	}
	slices.Sort(params)
	if len(params) == 0 {
		return ""
	}
	return ";" + strings.Join(params, ";")
}

func singletonMergeProperty(kind string) string {
	switch kind {
	case "X-ANNIVERSARY":
		return "ANNIVERSARY"
	case "BDAY", "ANNIVERSARY", "GENDER", "CLASS", "SORT-STRING":
		return kind
	}
	return ""
}

func (m *CardMerge) addBundle(bundle []mergeProperty, version string) error {
	for i, line := range bundle {
		bundle[i] = convertMergeProperty(line, version, m.version)
	}
	if m.seen[bundleKey(bundle)] {
		return nil
	}
	group := bundle[0].group
	merged := make([]mergeProperty, 0, len(bundle))
	label := ""
	syntheticGroup := false
	for _, line := range bundle {
		kind := singletonMergeProperty(line.kind)
		if m.singletons[kind] {
			switch kind {
			case "BDAY":
				label = "Birthday"
			case "ANNIVERSARY":
				label = "Anniversary"
			default:
				continue
			}
			line.rename("X-ABDATE")
			if value, ok := fullDate(line.value, "2006-01-02"); ok {
				line.value = value
			}
			syntheticGroup = group == ""
		}
		merged = append(merged, line)
	}
	if len(merged) == 0 || (len(merged) == 1 && merged[0].kind == "X-ABLABEL") {
		return nil
	}
	if label != "" && !slices.ContainsFunc(merged, func(line mergeProperty) bool { return line.kind == "X-ABLABEL" }) {
		head := "X-ABLABEL"
		if group != "" {
			head = group + "." + head
		}
		merged = append(merged, mergeProperty{head: head, group: group, kind: "X-ABLABEL", value: label})
	}
	key := bundleKey(merged)
	if m.seen[key] {
		return nil
	}
	prefix := ""
	if syntheticGroup || (group != "" && m.groups[group]) {
		for {
			prefix = fmt.Sprintf("item%d", m.nextGroup)
			m.nextGroup++
			if !m.groups[prefix] {
				break
			}
		}
	}
	for _, line := range merged {
		raw := line.raw
		if prefix != "" || raw == "" {
			head := line.head
			if prefix != "" {
				if line.group != "" {
					_, head, _ = strings.Cut(head, ".")
				}
				head = prefix + "." + head
			}
			raw = fold(head+":"+line.value, m.ending)
		} else if strings.HasSuffix(raw, "\r\n") != (m.ending == "\r\n") {
			raw = strings.ReplaceAll(strings.ReplaceAll(raw, "\r\n", "\n"), "\n", m.ending)
		}
		if m.card.Len()+len(raw)+len(m.end) > MaxCardBytes {
			return ErrCardTooLarge
		}
		m.card.WriteString(raw)
		if kind := singletonMergeProperty(line.kind); kind != "" {
			m.singletons[kind] = true
		}
	}
	m.seen[key] = true
	if prefix != "" {
		group = prefix
	}
	m.groups[group] = true
	return nil
}

func convertMergeProperty(line mergeProperty, from, to string) mergeProperty {
	if from == to {
		return line
	}
	// Apple vCard 3.0 cards use an extension for anniversaries. Keep the
	// original property group, parameters and any Apple label.
	switch {
	case to == "3.0" && line.kind == "ANNIVERSARY":
		line.rename("X-ANNIVERSARY")
	case to == "4.0" && line.kind == "X-ANNIVERSARY":
		line.rename("ANNIVERSARY")
	}
	switch line.kind {
	case "BDAY", "ANNIVERSARY", "X-ANNIVERSARY":
		layout := "20060102"
		if to == "3.0" {
			layout = "2006-01-02"
		}
		if valueType(line.head) != "text" {
			if value, ok := fullDate(line.value, layout); ok {
				line.value, line.raw = value, ""
				line.replaceParameters(nil, "VALUE")
			}
		}
	case "PHOTO", "LOGO", "SOUND":
		line.convertMedia(to)
	case "TEL":
		// vCard 3.0 has no tel: URIs; its phone values are plain text.
		if to == "3.0" && len(line.value) >= len("tel:") && strings.EqualFold(line.value[:len("tel:")], "tel:") {
			line.value = line.value[len("tel:"):]
			line.replaceParameters(nil, "VALUE")
		}
	}
	return line
}

func fullDate(value, layout string) (string, bool) {
	for _, input := range []string{"2006-01-02", "20060102"} {
		if parsed, err := time.Parse(input, value); err == nil {
			return parsed.Format(layout), true
		}
	}
	return value, false
}

func (line *mergeProperty) convertMedia(to string) {
	if to == "4.0" {
		mediaType, encoding := "", ""
		for _, parameter := range splitParameters(line.head)[1:] {
			key, value, _ := strings.Cut(parameter, "=")
			switch strings.ToUpper(key) {
			case "TYPE":
				mediaType = strings.ToLower(strings.Trim(value, `"`))
			case "ENCODING":
				encoding = strings.ToLower(strings.Trim(value, `"`))
			}
		}
		if encoding != "b" && encoding != "base64" {
			return
		}
		major := "image"
		if line.kind == "SOUND" {
			major = "audio"
		}
		mediaType = mime.FormatMediaType(major+"/"+mediaType, nil)
		if mediaType == "" {
			mediaType = "application/octet-stream"
		}
		line.value = "data:" + mediaType + ";base64," + line.value
		line.replaceParameters(nil, "ENCODING", "TYPE", "VALUE")
		return
	}
	if header, data, ok := strings.Cut(line.value, ";base64,"); ok && strings.HasPrefix(header, "data:") {
		media, err := url.PathUnescape(data)
		mediaType, _, typeErr := mime.ParseMediaType(strings.TrimPrefix(header, "data:"))
		_, subtype, typed := strings.Cut(mediaType, "/")
		_, decodeErr := base64.StdEncoding.DecodeString(media)
		if err == nil && typeErr == nil && decodeErr == nil && typed && !strings.ContainsAny(media, "\r\n") {
			line.value = media
			line.replaceParameters([]string{"ENCODING=b", "TYPE=" + strings.ToUpper(subtype)}, "VALUE", "MEDIATYPE", "ENCODING", "TYPE")
			return
		}
	}
	line.replaceParameters([]string{"VALUE=uri"}, "VALUE")
}

func (line *mergeProperty) replaceParameters(add []string, remove ...string) {
	parts := splitParameters(line.head)
	head := parts[:1]
	for _, part := range parts[1:] {
		key, _, _ := strings.Cut(part, "=")
		if !slices.Contains(remove, strings.ToUpper(key)) {
			head = append(head, part)
		}
	}
	line.head, line.raw = strings.Join(append(head, add...), ";"), ""
}

func (line *mergeProperty) rename(kind string) {
	name, params, ok := strings.Cut(line.head, ";")
	if prefix, _, grouped := strings.Cut(name, "."); grouped {
		line.head = prefix + "." + kind
	} else {
		line.head = kind
	}
	if ok {
		line.head += ";" + params
	}
	line.kind, line.raw = kind, ""
}
