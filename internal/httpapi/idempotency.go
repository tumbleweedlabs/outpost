package httpapi

import (
	"context"
	"net/http"

	"github.com/danielgtaylor/huma/v2"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/httpx"
)

type creationWriter = httpx.WriteTxFunc

type creationOptions struct {
	writer             func(string) creationWriter
	protectRequestHash bool
	requireStepUp      func(ctx context.Context, q *sqlcgen.Queries, r *http.Request, rawBody []byte, isReplay bool) (bool, error)
	beforeTx           func(ctx context.Context, principal *authctx.Principal, r *http.Request, rawBody []byte) (context.Context, error)
	mapError           func(ctx context.Context, err error) *Problem
}

func idempotencyEngine(deps Dependencies) httpx.IdempotencyEngine {
	var cipher httpx.IdempotencyCipher
	if deps.Crypto != nil {
		if c := deps.Crypto(); c != nil {
			cipher = c
		}
	}
	return httpx.IdempotencyEngine{
		Cipher: cipher,
		Clock:  deps.Clock,
	}
}

func transactionalCreation(deps Dependencies, admin, stepUp bool) func(huma.Context, func(huma.Context)) {
	return transactionalCreationWithOptions(deps, admin, stepUp, creationOptions{})
}

func transactionalCreationWithOptions(deps Dependencies, admin, stepUp bool, opts creationOptions) func(huma.Context, func(huma.Context)) {
	return httpx.TransactionalCreation(httpx.TransactionalCreationConfig{
		PreCheck: func(_ context.Context, principal *authctx.Principal) *Problem {
			if _, err := availableAuth(deps); err != nil {
				return problemFromError(err)
			}
			// A committed step-up-gated response can contain a credential.
			if stepUp && principal.AuthKind != authctx.AuthKindSession {
				return NewProblem(http.StatusForbidden, "step_up_required", auth.ErrStepUpRequired.Error())
			}
			if deps.Store == nil || deps.Crypto == nil || deps.Store() == nil || deps.Crypto() == nil {
				return NewProblem(http.StatusServiceUnavailable, "service_unavailable", "storage unavailable")
			}
			return nil
		},
		Cipher: func() httpx.IdempotencyCipher {
			if deps.Crypto == nil {
				return nil
			}
			c := deps.Crypto()
			if c == nil {
				return nil
			}
			return c
		},
		Clock: deps.Clock,
		WriteTx: func(workspaceID string) httpx.WriteTxFunc {
			if opts.writer != nil {
				return opts.writer(workspaceID)
			}
			if deps.Store == nil {
				return nil
			}
			store := deps.Store()
			if store == nil {
				return nil
			}
			return store.WriteTx
		},
		ReadQueries: func() *sqlcgen.Queries {
			if deps.Store == nil {
				return nil
			}
			store := deps.Store()
			if store == nil {
				return nil
			}
			return store.Queries()
		},
		BeforeTx: opts.beforeTx,
		AuthorizeReplayRequest: func(ctx context.Context, q *sqlcgen.Queries, principal *authctx.Principal, r *http.Request, rawBody []byte) error {
			svc, err := availableAuth(deps)
			if err != nil {
				return err
			}
			// Replaying a committed creation requires a current authorized
			// session. Routes with conditional step-up (such as custom-storage
			// invites) may additionally enforce step-up on replay.
			replayStepUp := false
			if opts.requireStepUp != nil {
				need, err := opts.requireStepUp(ctx, q, r, rawBody, true)
				if err != nil {
					return err
				}
				replayStepUp = need
			}
			return svc.AuthorizeMutation(ctx, q, principal, admin, replayStepUp)
		},
		AuthorizeMutationRequest: func(ctx context.Context, q *sqlcgen.Queries, principal *authctx.Principal, r *http.Request, rawBody []byte) error {
			svc, err := availableAuth(deps)
			if err != nil {
				return err
			}
			mutStepUp := stepUp
			if !mutStepUp && opts.requireStepUp != nil {
				need, err := opts.requireStepUp(ctx, q, r, rawBody, false)
				if err != nil {
					return err
				}
				mutStepUp = need
			}
			return svc.AuthorizeMutation(ctx, q, principal, admin, mutStepUp)
		},
		MapError: func(ctx context.Context, err error) *Problem {
			if opts.mapError != nil {
				return opts.mapError(ctx, err)
			}
			return mapAuthError(ctx, deps.Logger, err)
		},
		ProtectRequestHash: opts.protectRequestHash,
	})
}
