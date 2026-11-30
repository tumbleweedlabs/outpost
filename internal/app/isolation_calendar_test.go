package app_test

import (
	"net/http"
	"net/url"
	"testing"
)

// Cross-Workspace isolation cases for calendars and events.
func init() {
	registerIsolationCases(map[isolationOperation]idIsolationCase{
		{http.MethodPost, calendarEventsPath + "/{id}/response"}: {target: func(t *testing.T, f isolationFixture) isolationTarget {
			target := calendarEventIsolationTarget(t, f)
			// A local event has no invitation to answer, so Alice gets 409.
			target.payload = map[string]string{"status": "accepted"}
			return target
		}, allowed: 409},
		{http.MethodPost, calendarImportsPath + "/preview"}:       {target: calendarImportIsolationTarget, allowed: http.StatusOK},
		{http.MethodPost, calendarImportsPath}:                    {target: calendarImportIsolationTarget, allowed: http.StatusAccepted},
		{http.MethodGet, calendarsPath + "/{id}/export"}:          {target: calendarIsolationTarget, allowed: http.StatusOK},
		{http.MethodGet, calendarEventsPath + "/{id}/export"}:     {target: calendarEventIsolationTarget, allowed: http.StatusOK},
		{http.MethodGet, calendarsPath + "/{id}"}:                 {target: calendarIsolationTarget, allowed: http.StatusOK},
		{http.MethodPatch, calendarsPath + "/{id}"}:               {target: renameCalendarIsolationTarget, allowed: http.StatusOK},
		{http.MethodPost, calendarEventsPath}:                     {target: calendarEventCreateIsolationTarget, allowed: http.StatusCreated},
		{http.MethodGet, calendarEventsPath + "/{id}"}:            {target: calendarEventIsolationTarget, allowed: http.StatusOK},
		{http.MethodPatch, calendarEventsPath + "/{id}"}:          {target: editCalendarEventIsolationTarget, allowed: http.StatusOK},
		{http.MethodPost, calendarEventsPath + "/{id}/duplicate"}: {target: duplicateCalendarEventIsolationTarget, allowed: http.StatusCreated},
		{http.MethodDelete, calendarEventsPath + "/{id}"}:         {target: calendarEventIsolationTarget, allowed: http.StatusNoContent},
		{http.MethodGet, calendarSearchPath}:                      {target: calendarIsolationTarget, queryID: "calendar_id", allowed: http.StatusOK},
		{http.MethodGet, calendarEventsPath + "/{id}/occurrence"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				cal := createCalendarHTTP(t, f)
				event := createCalendarEventHTTP(t, f, map[string]string{"calendar_id": cal.ID, "icalendar": searchSeries}, "")
				return isolationTarget{id: event.ID, query: url.Values{
					"date": {"2027-03-20"}, "recurrence_id": {"2027-03-10T23:30:00Z"},
				}}
			}, allowed: http.StatusOK,
		},
	})
}

func calendarImportIsolationTarget(t *testing.T, f isolationFixture) isolationTarget {
	t.Helper()
	cal := createCalendarHTTP(t, f)
	return isolationTarget{id: cal.ID, payload: map[string]string{"calendar_id": cal.ID, "icalendar": gardenEvent}}
}
