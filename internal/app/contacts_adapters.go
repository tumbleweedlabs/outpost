package app

import (
	"context"
	"errors"

	"github.com/tumbleweedlabs/outpost/internal/contacts"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
)

// contactsJobQueueAdapter bridges contacts.JobQueue onto jobs.Manager so
// internal/contacts does not import internal/jobs, keeping internal/auth ->
// internal/contacts free of internal/jobs.
type contactsJobQueueAdapter struct {
	mgr *jobs.Manager
}

func (a contactsJobQueueAdapter) EnqueueImportTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, kind string, payload []byte) (string, error) {
	job, err := a.mgr.EnqueueTx(ctx, q, jobs.EnqueueInput{
		WorkspaceID: workspaceID,
		Kind:        kind,
		Payload:     payload,
	})
	if err != nil {
		return "", err
	}
	return job.ID, nil
}

func (a contactsJobQueueAdapter) RegisterImportJob(kind string, fn func(ctx context.Context, run contacts.ImportJobRun) error) error {
	return a.mgr.Register(kind, jobs.PoolIO, func(ctx context.Context, run jobs.RunContext) error {
		err := fn(ctx, contactsJobRunAdapter{run: run})
		if err == nil {
			return nil
		}
		var perm contacts.PermanentJobError
		if errors.As(err, &perm) {
			return jobs.Permanent(perm.Err)
		}
		if errors.Is(err, contacts.ErrJobLeaseLost) {
			return jobs.ErrLeaseLost
		}
		return err
	})
}

type contactsJobRunAdapter struct {
	run jobs.RunContext
}

func (r contactsJobRunAdapter) WorkspaceID() string { return r.run.Job.WorkspaceID }
func (r contactsJobRunAdapter) Payload() []byte     { return r.run.Job.Payload }

func (r contactsJobRunAdapter) UpdateProgress(ctx context.Context, progress []byte) error {
	err := r.run.UpdateProgress(ctx, progress)
	if errors.Is(err, jobs.ErrLeaseLost) {
		return contacts.ErrJobLeaseLost
	}
	return err
}

func (r contactsJobRunAdapter) CompleteTx(ctx context.Context, q *sqlcgen.Queries, progress []byte) error {
	err := r.run.CompleteTx(ctx, q, progress)
	if errors.Is(err, jobs.ErrLeaseLost) {
		return contacts.ErrJobLeaseLost
	}
	return err
}
