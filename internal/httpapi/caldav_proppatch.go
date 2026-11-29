package httpapi

import (
	"context"
	"database/sql"
	"encoding/xml"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/tumbleweedlabs/outpost/internal/dav"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

const (
	calendarServerNamespace = "http://calendarserver.org/ns/"
	appleCalendarNamespace  = "http://apple.com/ns/ical/"
	defaultDAVColor         = "#3b82f6"
)

var appleSymbolicColorPattern = regexp.MustCompile(`^[a-zA-Z0-9_-]{0,32}$`)
var appleColorPattern = regexp.MustCompile(`^#[0-9a-fA-F]{6}([0-9a-fA-F]{2})?$`)

func collectionProperty(namespace, name, value string) dav.Element {
	return dav.Element{XMLName: xml.Name{Space: namespace, Local: name}, Text: value}
}

type calendarPropertyEdit struct {
	property dav.Element
	remove   bool
}

func (d calDAVRequest) proppatch(w http.ResponseWriter, r *http.Request) error {
	doc, err := readDAVDocument(w, r)
	if err != nil {
		return err
	}
	edits, err := readCalendarPropertyEdits(doc)
	if err != nil {
		return err
	}
	var results []dav.PropertyResult
	var versionTag string
	err = d.store.WriteTx(r.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := d.authorizeWrite(ctx, q); err != nil {
			return err
		}
		cal, err := d.calendar(ctx, q)
		if err != nil {
			return err
		}
		versionTag = davCollectionETag(cal)
		if _, err := d.checkDAVIf(r, q, cal, versionTag); err != nil {
			return err
		}
		if status := davPreconditionStatus(r, versionTag, false, false); status != 0 {
			return davFailure{status: status}
		}
		next, evaluated := evaluateCalendarPropertyEdits(cal, edits)
		results = evaluated
		if cal == next {
			return nil
		}
		if err := q.UpdateDAVCalendarProperties(ctx, sqlcgen.UpdateDAVCalendarPropertiesParams{
			Name: next.Name, Color: next.Color, DavColorAlpha: next.DavColorAlpha,
			DavSymbolicColor: next.DavSymbolicColor, DavOrder: next.DavOrder,
			WorkspaceID: cal.WorkspaceID, ID: cal.ID,
		}); err != nil {
			return err
		}
		if cal.SyncConnectionID.Valid && (next.Name != cal.Name || next.Color != cal.Color) {
			// As in the browser, a native client's name or color for a synced
			// Calendar outlasts later provider changes.
			if err := q.SetDAVCollectionPreferences(ctx, sqlcgen.SetDAVCollectionPreferencesParams{
				WorkspaceID: cal.WorkspaceID, CalendarID: sql.NullString{String: cal.ID, Valid: true},
				NamePreference: next.Name != cal.Name, ColorPreference: next.Color != cal.Color,
			}); err != nil {
				return err
			}
		}
		next.DavRevision++
		versionTag = davCollectionETag(next)
		return recordCalendarChange(ctx, d.deps, q, cal.WorkspaceID, "calendar", cal.ID, "", calendarETag(cal.ID, cal.Version+1), wsync.OpUpsert)
	})
	if err != nil {
		return err
	}
	w.Header().Set("ETag", versionTag)
	return dav.WriteXML(w, http.StatusMultiStatus, dav.MultiStatus{
		Responses: []dav.Response{dav.PatchResponse(d.target.href, results)},
	})
}

func readCalendarPropertyEdits(doc dav.Element) ([]calendarPropertyEdit, error) {
	var edits []calendarPropertyEdit
	invalid := davFailure{status: http.StatusBadRequest}
	if doc.XMLName != dav.Property("propertyupdate").XMLName || len(doc.Children) == 0 {
		return nil, invalid
	}
	for _, change := range doc.Children {
		remove := change.XMLName == dav.Property("remove").XMLName
		if (!remove && change.XMLName != dav.Property("set").XMLName) ||
			len(change.Children) != 1 || change.Children[0].XMLName != dav.Property("prop").XMLName ||
			len(change.Children[0].Children) == 0 {
			return nil, invalid
		}
		for _, property := range change.Children[0].Children {
			edits = append(edits, calendarPropertyEdit{property: property, remove: remove})
		}
	}
	return edits, nil
}

func evaluateCalendarPropertyEdits(cal sqlcgen.Calendar, edits []calendarPropertyEdit) (sqlcgen.Calendar, []dav.PropertyResult) {
	next := cal
	results := make([]dav.PropertyResult, 0, len(edits))
	failed := false
	for _, edit := range edits {
		result := applyCalendarPropertyEdit(&next, edit)
		results = append(results, result)
		failed = failed || result.Status != http.StatusOK
	}
	if failed {
		for i := range results {
			if results[i].Status == http.StatusOK {
				results[i].Status = http.StatusFailedDependency
			}
		}
		return cal, results
	}
	return next, results
}

func applyCalendarPropertyEdit(cal *sqlcgen.Calendar, edit calendarPropertyEdit) dav.PropertyResult {
	property := edit.property
	result := dav.PropertyResult{Name: property.XMLName, Status: http.StatusConflict}
	value := strings.TrimSpace(property.Text)
	if len(property.Children) != 0 || (edit.remove && value != "") {
		return result
	}
	switch property.XMLName {
	case dav.Property("displayname").XMLName:
		if edit.remove || value == "" || utf8.RuneCountInString(value) > 128 {
			return result
		}
		cal.Name = value
	case collectionProperty(appleCalendarNamespace, "calendar-color", "").XMLName:
		symbolic := davAttribute(property, "symbolic-color")
		if edit.remove {
			value, symbolic = defaultDAVColor+"FF", ""
		}
		if !appleColorPattern.MatchString(value) || !appleSymbolicColorPattern.MatchString(symbolic) {
			return result
		}
		cal.Color = strings.ToLower(value[:7])
		cal.DavColorAlpha = strings.ToUpper(value[7:])
		cal.DavSymbolicColor = symbolic
	case collectionProperty(appleCalendarNamespace, "calendar-order", "").XMLName:
		order := int64(0)
		if !edit.remove {
			var err error
			order, err = strconv.ParseInt(value, 10, 32)
			if err != nil {
				return result
			}
		}
		cal.DavOrder = order
	default:
		result.Status = http.StatusForbidden
		condition := dav.Property("cannot-modify-protected-property")
		result.Condition = &condition
		return result
	}
	result.Status = http.StatusOK
	return result
}
