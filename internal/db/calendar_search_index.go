package db

import (
	"database/sql/driver"
	"errors"
	"sync/atomic"

	"modernc.org/sqlite"
)

// CalendarSearchDocumentsFunc projects canonical iCalendar text to the JSON
// array expected by the calendar_search_updates trigger.
type CalendarSearchDocumentsFunc func(raw string) (string, error)

var calendarSearchDocumentsFn atomic.Pointer[CalendarSearchDocumentsFunc]

// RegisterCalendarSearchDocuments installs the iCalendar FTS projection used by
// the outpost_calendar_search_documents SQLite scalar function and returns the
// previously installed callback (if any). It is called from internal/calendar's
// init so internal/db does not import internal/calendar. Any binary or test
// that writes Calendar rows (or runs migrations/triggers touching
// calendar_search_updates) must link internal/calendar so this callback is
// registered before SQLite invokes the scalar function.
func RegisterCalendarSearchDocuments(fn CalendarSearchDocumentsFunc) CalendarSearchDocumentsFunc {
	var prev *CalendarSearchDocumentsFunc
	if fn == nil {
		prev = calendarSearchDocumentsFn.Swap(nil)
	} else {
		prev = calendarSearchDocumentsFn.Swap(&fn)
	}
	if prev == nil {
		return nil
	}
	return *prev
}

func init() {
	sqlite.MustRegisterDeterministicScalarFunction("outpost_calendar_search_documents", 1,
		func(_ *sqlite.FunctionContext, args []driver.Value) (driver.Value, error) {
			fn := calendarSearchDocumentsFn.Load()
			if fn == nil {
				return nil, errors.New("db: calendar search documents function not registered; import internal/calendar")
			}
			raw, _ := args[0].(string)
			return (*fn)(raw)
		})
}
