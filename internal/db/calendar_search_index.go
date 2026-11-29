package db

import (
	"database/sql/driver"
	"encoding/json"

	"github.com/tumbleweedlabs/outpost/internal/calendar"
	"modernc.org/sqlite"
)

func init() {
	sqlite.MustRegisterDeterministicScalarFunction("outpost_calendar_search_documents", 1,
		func(_ *sqlite.FunctionContext, args []driver.Value) (driver.Value, error) {
			raw, _ := args[0].(string)
			docs, err := json.Marshal(calendar.SearchDocuments(raw))
			return string(docs), err
		})
}
