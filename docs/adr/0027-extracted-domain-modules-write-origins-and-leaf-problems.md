---
status: accepted
---

# Extracted domain modules use explicit Write Origins, Provider Outbox seams, and leaf HTTP problems

When Calendar, Contacts, and Sync Connections were extracted out of `internal/httpapi` into `internal/calendar`, `internal/contacts`, and `internal/syncconn`, two cross-cutting rules needed to hold across package boundaries without creating import cycles or breaking existing API error responses:

1. **Outbound provider sync must never echo pulled changes back upstream, and must stay atomic with local writes.** Before extraction, handlers coordinated local SQLite writes and `dav_pushes` rows inside `httpapi`. Once Calendar and Contacts owned their own persistence, `syncconn` needed to write mirrored provider updates through `calendar.Service` and `contacts.Service` while those same services needed to enqueue outbound pushes for User, DAV, import, and invitation writes — all inside one SQLite write transaction.
2. **Existing HTTP error responses had to stay byte-compatible during the v1.0.1 refactor.** Every route in Calendar, Contacts, and Sync Connections already returned specific RFC 9457 status codes, error codes, and detail messages pinned by contract and integration tests.

## Decision

- **Require an explicit Write Origin (`Origin`) on every Calendar and Contacts mutation.** Callers pass a typed `Origin` (`OriginUser`, `OriginImport`, `OriginDAV`, `OriginInvitation`, or `OriginProviderMirror`) instead of a boolean flag or implicit default. `OriginProviderMirror` suppresses outbound provider queueing and organizer invitation emails, while local origins route through the outbox. This makes echo prevention visible at every call site and lets conflict resolution ("keep local") apply a local copy with `OriginProviderMirror` and insert one explicit push row in the same SQLite transaction.
- **Keep outbound push queueing behind a transactional `ProviderOutbox` seam.** `internal/calendar` and `internal/contacts` define narrow `ProviderOutbox` interfaces (`OnEventUpsertTx`, `OnEventDeleteTx`, `OnContactUpsertTx`, etc.) that take the active `*sqlcgen.Queries` transaction handle. `internal/syncconn.Service` implements both interfaces. Because the seam is inverted, `calendar` and `contacts` never import `syncconn` or `providersync`, yet every local write and its `dav_pushes` row commit or roll back in one SQLite transaction.
- **Return leaf `httpx.Problem` errors from extracted services in v1.0.1.** `internal/httpx` is a zero-domain-import leaf package (`httpx.Problem`, `httpx.AuthorizeMutationFunc`, idempotency helpers). Rather than inventing dozens of new domain sentinel error types and remapping them back to the exact same RFC 9457 payloads in `httpapi`, the extracted services return `*httpx.Problem` directly for validation, precondition, and conflict errors (leaving auth and unexpected errors unwrapped for callers). `httpapi` stays a thin adapter and the OpenAPI contract and error responses stay unchanged.

## Considered options

- **Boolean `skipSync` flags on Calendar and Contacts methods.** Rejected: a boolean hides *why* sync or organizer mail is skipped and defaults to `false`, which makes echo bugs easy to introduce when new callers (such as conflict resolution or DAV writes) are added.
- **Post-commit callbacks or an async event bus for provider pushes.** Rejected: queueing `dav_pushes` outside the SQLite write transaction would let a local edit commit while its upstream push is lost on crash or error. Passing `*sqlcgen.Queries` through `ProviderOutbox` keeps the local row and outbox row atomic.
- **Pure domain error types with a translation layer in `internal/httpapi`.** Deferred: translating every legacy validation, precondition, and conflict message through new intermediate error structs during the v1.0.1 extraction would add churn and risk subtle status/code regressions with no user-visible benefit. Domain modules can still introduce typed sentinel errors (such as `ErrSenderNotFound`, `ErrSMTPNotConfigured`, `ErrAccountNotFound`) wherever callers branch on them in Go code.
