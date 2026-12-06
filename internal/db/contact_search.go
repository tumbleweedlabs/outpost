package db

import (
	"database/sql/driver"
	"errors"
	"sync/atomic"

	"modernc.org/sqlite"
)

// ContactSearchFieldsFunc projects a canonical vCard to the JSON object
// expected by the contact_search_source view.
type ContactSearchFieldsFunc func(card string) (string, error)

var contactSearchFieldsFn atomic.Pointer[ContactSearchFieldsFunc]

// RegisterContactSearchFields installs the vCard FTS projection used by the
// outpost_contact_search_fields SQLite scalar function. It is called from
// internal/contacts's init so internal/db does not import internal/contacts.
// Any binary or test that writes Contacts rows (or runs migrations/triggers
// touching contact_search_source) must link internal/contacts so this callback
// is registered before SQLite invokes the scalar function.
func RegisterContactSearchFields(fn ContactSearchFieldsFunc) {
	if fn == nil {
		contactSearchFieldsFn.Store(nil)
		return
	}
	contactSearchFieldsFn.Store(&fn)
}

func init() {
	sqlite.MustRegisterDeterministicScalarFunction("outpost_contact_search_fields", 1,
		func(_ *sqlite.FunctionContext, args []driver.Value) (driver.Value, error) {
			fn := contactSearchFieldsFn.Load()
			if fn == nil {
				return nil, errors.New("db: contact search fields function not registered; import internal/contacts")
			}
			card, _ := args[0].(string)
			return (*fn)(card)
		})
}
