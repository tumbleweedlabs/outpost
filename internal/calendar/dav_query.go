package calendar

import (
	"context"
	"errors"
	"time"

	"github.com/emersion/go-ical"
)

// DAVTimeRange matches iCalendar instances against a half-open UTC range.
// Floating times and DATE values use the request's VTIMEZONE, or UTC by default.
type DAVTimeRange struct {
	window OccurrenceWindow
}

var ErrDAVQueryTimezone = errors.New("invalid CalDAV query timezone")

func NewDAVTimeRange(ctx context.Context, start, end, timezone string) (DAVTimeRange, error) {
	from, to := time.Date(1, 1, 1, 0, 0, 0, 0, time.UTC), time.Date(10000, 1, 1, 0, 0, 0, 0, time.UTC)
	var err error
	if start != "" {
		from, err = time.Parse(icalDateTime+"Z", start)
		if err != nil || len(start) != len(icalDateTime+"Z") || from.Year() < 1 {
			return DAVTimeRange{}, errors.New("invalid CalDAV range start")
		}
	}
	if end != "" {
		to, err = time.Parse(icalDateTime+"Z", end)
		if err != nil || len(end) != len(icalDateTime+"Z") || to.Year() < 1 {
			return DAVTimeRange{}, errors.New("invalid CalDAV range end")
		}
	}
	if (start == "" && end == "") || !from.Before(to) {
		return DAVTimeRange{}, errors.New("invalid CalDAV time range")
	}

	window := OccurrenceWindow{Start: from, End: to, fromInstant: from, toInstant: to, matchOnly: true}
	if end == "" {
		// For an open-ended query an offset can affect inclusion at the
		// lower boundary. Do not pre-expand custom zones to year 10000.
		window.clockThrough = from.AddDate(1, 0, 0)
	}
	if timezone != "" {
		cal, err := decodeCalendar(timezone)
		if err != nil || len(cal.Children) != 1 || cal.Children[0].Name != ical.CompTimezone {
			return DAVTimeRange{}, ErrDAVQueryTimezone
		}
		through := to
		if !window.clockThrough.IsZero() {
			through = window.clockThrough
		}
		zone := readObservanceZone(ctx, cal.Children[0], through)
		if zone == nil {
			return DAVTimeRange{}, ErrDAVQueryTimezone
		}
		// Resolve floating values and DATE boundaries using the same clock as
		// the requested zone. A wall boundary alone can be ambiguous at a fold.
		window.floatingZone = zone
	}
	return DAVTimeRange{window: window}, nil
}

func (r DAVTimeRange) Matches(ctx context.Context, raw string) (match, complete bool, err error) {
	expanded, err := ExpandOccurrences(ctx, raw, r.window)
	return len(expanded.Occurrences) != 0, !expanded.Incomplete, err
}
