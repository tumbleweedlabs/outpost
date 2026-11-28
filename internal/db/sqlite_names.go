package db

import (
	"database/sql/driver"

	"golang.org/x/text/cases"
	"golang.org/x/text/unicode/norm"
	"modernc.org/sqlite"
)

var foldText = cases.Fold()

// FoldText normalizes and case-folds Workspace names for matching.
func FoldText(value string) string {
	return norm.NFC.String(foldText.String(norm.NFC.String(value)))
}

func init() {
	sqlite.MustRegisterDeterministicScalarFunction("outpost_filename_key", 1,
		func(_ *sqlite.FunctionContext, args []driver.Value) (driver.Value, error) {
			name, _ := args[0].(string)
			return FoldText(name), nil
		})
}
