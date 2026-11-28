package db

import (
	"database/sql/driver"

	"github.com/tumbleweedlabs/outpost/internal/contacts"
	"modernc.org/sqlite"
)

func init() {
	// Keep the list's photo availability check consistent with the photo
	// endpoint without returning whole vCards with list results.
	sqlite.MustRegisterDeterministicScalarFunction("outpost_contact_has_embedded_photo", 1,
		func(_ *sqlite.FunctionContext, args []driver.Value) (driver.Value, error) {
			card, _ := args[0].(string)
			photo, _ := contacts.EmbeddedPhoto(card)
			return photo != nil, nil
		})
}
