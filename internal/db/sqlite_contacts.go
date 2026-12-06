package db

import (
	"database/sql/driver"
	"errors"
	"sync/atomic"

	"modernc.org/sqlite"
)

// ContactHasEmbeddedPhotoFunc reports whether a canonical vCard carries a
// supported embedded raster photo.
type ContactHasEmbeddedPhotoFunc func(card string) bool

var contactHasEmbeddedPhotoFn atomic.Pointer[ContactHasEmbeddedPhotoFunc]

// RegisterContactHasEmbeddedPhoto installs the vCard embedded-photo check used
// by the outpost_contact_has_embedded_photo SQLite scalar function. It is
// called from internal/contacts's init so internal/db does not import
// internal/contacts.
func RegisterContactHasEmbeddedPhoto(fn ContactHasEmbeddedPhotoFunc) {
	if fn == nil {
		contactHasEmbeddedPhotoFn.Store(nil)
		return
	}
	contactHasEmbeddedPhotoFn.Store(&fn)
}

func init() {
	// Keep the list's photo availability check consistent with the photo
	// endpoint without returning whole vCards with list results.
	sqlite.MustRegisterDeterministicScalarFunction("outpost_contact_has_embedded_photo", 1,
		func(_ *sqlite.FunctionContext, args []driver.Value) (driver.Value, error) {
			fn := contactHasEmbeddedPhotoFn.Load()
			if fn == nil {
				return nil, errors.New("db: contact embedded photo function not registered; import internal/contacts")
			}
			card, _ := args[0].(string)
			return (*fn)(card), nil
		})
}
