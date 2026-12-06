package db

import (
	"database/sql/driver"
	"sync/atomic"

	"modernc.org/sqlite"
)

// TaskDescriptionPlainTextFunc converts a Markdown task description into
// plain text for tasks_fts indexing.
type TaskDescriptionPlainTextFunc func(raw string) string

var taskDescriptionPlainTextFn atomic.Pointer[TaskDescriptionPlainTextFunc]

// RegisterTaskDescriptionPlainText installs the Markdown-to-plain-text
// projection used by the outpost_task_description_plain_text SQLite scalar
// function during migration backfill. It is called from internal/tasks's init
// so internal/db does not import internal/tasks.
func RegisterTaskDescriptionPlainText(fn TaskDescriptionPlainTextFunc) {
	if fn == nil {
		taskDescriptionPlainTextFn.Store(nil)
		return
	}
	taskDescriptionPlainTextFn.Store(&fn)
}

func init() {
	sqlite.MustRegisterDeterministicScalarFunction("outpost_task_description_plain_text", 1,
		func(_ *sqlite.FunctionContext, args []driver.Value) (driver.Value, error) {
			raw, _ := args[0].(string)
			if fn := taskDescriptionPlainTextFn.Load(); fn != nil {
				return (*fn)(raw), nil
			}
			return raw, nil
		})
}
