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

// ContactBirthdayProjectionFunc projects a Contact's birthday into a JSON
// object {"month":M,"day":D,"summary":"..."} or returns ok=false when the
// vCard has no usable BDAY.
type ContactBirthdayProjectionFunc func(firstName, lastName, organization, card string) (string, bool, error)

// ContactEmailsFunc projects a Contact's canonical vCard into a JSON array of
// deduplicated normalized lowercase valid email addresses.
type ContactEmailsFunc func(card string) (string, error)

// ContactAddressesFunc projects a Contact's vCard ADR postal addresses into a
// JSON array of normalized address records for migration backfill.
type ContactAddressesFunc func(firstName, lastName, organization, card string) (string, error)

var (
	contactHasEmbeddedPhotoFn   atomic.Pointer[ContactHasEmbeddedPhotoFunc]
	contactBirthdayProjectionFn atomic.Pointer[ContactBirthdayProjectionFunc]
	contactEmailsFn             atomic.Pointer[ContactEmailsFunc]
	contactAddressesFn          atomic.Pointer[ContactAddressesFunc]
)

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

// RegisterContactBirthdayProjection installs the vCard birthday projection
// used by the outpost_contact_birthday SQLite scalar function during migration
// backfill. It is called from internal/contacts's init so internal/db does not
// import internal/contacts.
func RegisterContactBirthdayProjection(fn ContactBirthdayProjectionFunc) {
	if fn == nil {
		contactBirthdayProjectionFn.Store(nil)
		return
	}
	contactBirthdayProjectionFn.Store(&fn)
}

// RegisterContactEmails installs the vCard email extraction used by the
// outpost_contact_emails SQLite scalar function during migration backfill. It
// is called from internal/contacts's init so internal/db does not import
// internal/contacts.
func RegisterContactEmails(fn ContactEmailsFunc) {
	if fn == nil {
		contactEmailsFn.Store(nil)
		return
	}
	contactEmailsFn.Store(&fn)
}

// RegisterContactAddresses installs the vCard ADR postal address projection
// used by the outpost_contact_addresses SQLite scalar function during
// migration backfill. It is called from internal/contacts's init so
// internal/db does not import internal/contacts.
func RegisterContactAddresses(fn ContactAddressesFunc) {
	if fn == nil {
		contactAddressesFn.Store(nil)
		return
	}
	contactAddressesFn.Store(&fn)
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
	sqlite.MustRegisterDeterministicScalarFunction("outpost_contact_birthday", 4,
		func(_ *sqlite.FunctionContext, args []driver.Value) (driver.Value, error) {
			fn := contactBirthdayProjectionFn.Load()
			if fn == nil {
				return nil, errors.New("db: contact birthday projection function not registered; import internal/contacts")
			}
			firstName, _ := args[0].(string)
			lastName, _ := args[1].(string)
			organization, _ := args[2].(string)
			card, _ := args[3].(string)
			raw, ok, err := (*fn)(firstName, lastName, organization, card)
			if err != nil {
				return nil, err
			}
			if !ok {
				return nil, nil
			}
			return raw, nil
		})
	sqlite.MustRegisterDeterministicScalarFunction("outpost_contact_emails", 1,
		func(_ *sqlite.FunctionContext, args []driver.Value) (driver.Value, error) {
			fn := contactEmailsFn.Load()
			if fn == nil {
				return nil, errors.New("db: contact emails function not registered; import internal/contacts")
			}
			card, _ := args[0].(string)
			return (*fn)(card)
		})
	sqlite.MustRegisterDeterministicScalarFunction("outpost_contact_addresses", 4,
		func(_ *sqlite.FunctionContext, args []driver.Value) (driver.Value, error) {
			fn := contactAddressesFn.Load()
			if fn == nil {
				return nil, errors.New("db: contact addresses function not registered; import internal/contacts")
			}
			firstName, _ := args[0].(string)
			lastName, _ := args[1].(string)
			organization, _ := args[2].(string)
			card, _ := args[3].(string)
			return (*fn)(firstName, lastName, organization, card)
		})
}
