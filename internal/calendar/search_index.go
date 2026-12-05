package calendar

import (
	"encoding/json"

	"github.com/tumbleweedlabs/outpost/internal/db"
)

func init() {
	db.RegisterCalendarSearchDocuments(func(raw string) (string, error) {
		docs, err := json.Marshal(SearchDocuments(raw))
		return string(docs), err
	})
}
