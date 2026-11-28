package db

import (
	"database/sql/driver"

	"golang.org/x/text/cases"
	"golang.org/x/text/unicode/norm"
	"modernc.org/sqlite"
)

func init() {
	fold := cases.Fold()
	sqlite.MustRegisterDeterministicScalarFunction("outpost_filename_key", 1,
		func(_ *sqlite.FunctionContext, args []driver.Value) (driver.Value, error) {
			name, _ := args[0].(string)
			return norm.NFC.String(fold.String(norm.NFC.String(name))), nil
		})
}
