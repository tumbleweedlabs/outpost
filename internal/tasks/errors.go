package tasks

import (
	"errors"
	"fmt"
)

var (
	// ErrNotFound indicates a Task or Column does not exist in the Workspace.
	ErrNotFound = errors.New("tasks: not found")
	// ErrValidation indicates invalid caller input (HTTP 422).
	ErrValidation = errors.New("tasks: validation failed")
	// ErrNestingTooDeep indicates an attempt to nest a Subtask more than one level deep (HTTP 422).
	ErrNestingTooDeep = errors.New("tasks: subtasks cannot be nested more than one level deep")
	// ErrDependencyCycle indicates a Waiting On task dependency would form a cycle (HTTP 409).
	ErrDependencyCycle = errors.New("tasks: dependency cycle detected")
	// ErrColumnProtected indicates an attempt to delete the protected Inbox or Done Column (HTTP 409).
	ErrColumnProtected = errors.New("tasks: Inbox and Done columns cannot be deleted")
	// ErrPreconditionRequired indicates a missing If-Match header on a conditional write (HTTP 428).
	ErrPreconditionRequired = errors.New("tasks: If-Match header is required")
	// ErrInvalidCursor indicates a malformed pagination cursor (HTTP 422).
	ErrInvalidCursor = errors.New("tasks: invalid cursor")
)

// VersionConflictError is returned when an If-Match header does not match the current ETag (HTTP 412).
type VersionConflictError struct {
	CurrentETag string
}

func (e *VersionConflictError) Error() string {
	return fmt.Sprintf("tasks: version conflict (current ETag %s)", e.CurrentETag)
}
