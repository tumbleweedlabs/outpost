package contacts

import (
	"context"
	"errors"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
)

// AuthorizeMutationFunc rechecks authentication and session state inside the
// same SQLite write transaction as a Contacts mutation.
type AuthorizeMutationFunc func(ctx context.Context, q *sqlcgen.Queries, p *authctx.Principal, admin, stepUp bool) error

// ProviderOutbox records outbound provider sync pushes inside the same SQLite
// write transaction as a Contact or Contact Group mutation.
type ProviderOutbox interface {
	OnContactUpsertTx(ctx context.Context, q *sqlcgen.Queries, contact sqlcgen.Contact) error
	OnContactDeleteTx(ctx context.Context, q *sqlcgen.Queries, contact sqlcgen.Contact) error
	OnGroupUpsertTx(ctx context.Context, q *sqlcgen.Queries, group sqlcgen.ContactGroup) error
	OnGroupDeleteTx(ctx context.Context, q *sqlcgen.Queries, group sqlcgen.ContactGroup) error
}

// NopProviderOutbox is an explicit no-op ProviderOutbox for callers and tests
// with no outbound provider sync configured.
type NopProviderOutbox struct{}

func (NopProviderOutbox) OnContactUpsertTx(context.Context, *sqlcgen.Queries, sqlcgen.Contact) error {
	return nil
}

func (NopProviderOutbox) OnContactDeleteTx(context.Context, *sqlcgen.Queries, sqlcgen.Contact) error {
	return nil
}

func (NopProviderOutbox) OnGroupUpsertTx(context.Context, *sqlcgen.Queries, sqlcgen.ContactGroup) error {
	return nil
}

func (NopProviderOutbox) OnGroupDeleteTx(context.Context, *sqlcgen.Queries, sqlcgen.ContactGroup) error {
	return nil
}

// ErrJobLeaseLost signals that a background import job lost its lease mid-run
// and should be retried instead of failing permanently.
var ErrJobLeaseLost = errors.New("contacts: job lease lost")

// PermanentJobError marks a background import failure as non-retryable.
type PermanentJobError struct {
	Err error
}

func (e PermanentJobError) Error() string { return e.Err.Error() }
func (e PermanentJobError) Unwrap() error { return e.Err }

// ImportJobRun exposes durable job metadata and transactional completion
// callbacks to Contacts' import job runner without importing internal/jobs.
type ImportJobRun interface {
	WorkspaceID() string
	Payload() []byte
	UpdateProgress(ctx context.Context, progress []byte) error
	CompleteTx(ctx context.Context, q *sqlcgen.Queries, progress []byte) error
}

// JobQueue enqueues and registers Contacts' asynchronous background jobs.
type JobQueue interface {
	EnqueueImportTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, kind string, payload []byte) (jobID string, err error)
	RegisterImportJob(kind string, fn func(ctx context.Context, run ImportJobRun) error) error
}
