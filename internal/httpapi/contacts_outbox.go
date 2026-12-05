package httpapi

import (
	"context"

	"github.com/tumbleweedlabs/outpost/internal/contacts"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
)

// contactsProviderOutbox bridges Contacts' ProviderOutbox interface to the
// DAV/Google push queue in httpapi until Sync Connections is extracted in its
// own module (#500).
type contactsProviderOutbox struct {
	deps Dependencies
}

// NewContactsProviderOutbox constructs the ProviderOutbox implementation backed
// by httpapi's DAV/Google sync push queue.
func NewContactsProviderOutbox(deps Dependencies) contacts.ProviderOutbox {
	return contactsProviderOutbox{deps: deps}
}

func (o contactsProviderOutbox) OnContactUpsertTx(ctx context.Context, q *sqlcgen.Queries, contact sqlcgen.Contact) error {
	return noteCardPut(ctx, o.deps, q, contactCard(contact))
}

func (o contactsProviderOutbox) OnContactDeleteTx(ctx context.Context, q *sqlcgen.Queries, contact sqlcgen.Contact) error {
	return noteCardDelete(ctx, o.deps, q, contactCard(contact))
}

func (o contactsProviderOutbox) OnGroupUpsertTx(ctx context.Context, q *sqlcgen.Queries, group sqlcgen.ContactGroup) error {
	return noteCardPut(ctx, o.deps, q, groupCard(group))
}

func (o contactsProviderOutbox) OnGroupDeleteTx(ctx context.Context, q *sqlcgen.Queries, group sqlcgen.ContactGroup) error {
	return noteCardDelete(ctx, o.deps, q, groupCard(group))
}
