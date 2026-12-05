package app

import (
	"context"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/contacts"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

// startingCollections gives every new Workspace one Calendar and one Address
// Book, inside the transaction that creates its account. Each goes into the
// Workspace change log like any other, so a client that replays the log from
// its start learns of them. No live event is sent: nothing is listening yet on
// a Workspace that is still being created.
func startingCollections(clk clock.Clock) []auth.WorkspaceProvisioner {
	return []auth.WorkspaceProvisioner{
		func(ctx context.Context, q *sqlcgen.Queries, workspaceID string) error {
			calendarID, etag, err := calendar.ProvisionNewTx(ctx, q, workspaceID)
			if err != nil {
				return err
			}
			_, err = wsync.AppendChangeTx(ctx, q, clk, wsync.AppendInput{
				WorkspaceID: workspaceID, Pillar: "calendar", ResourceType: "calendar", ResourceID: calendarID, ETag: etag, Op: wsync.OpUpsert,
			})
			return err
		},
		func(ctx context.Context, q *sqlcgen.Queries, workspaceID string) error {
			bookID, err := contacts.ProvisionNewTx(ctx, q, workspaceID)
			if err != nil {
				return err
			}
			_, err = wsync.AppendChangeTx(ctx, q, clk, wsync.AppendInput{
				WorkspaceID: workspaceID, Pillar: "contacts", ResourceType: "address_book", ResourceID: bookID, Op: wsync.OpUpsert,
			})
			return err
		},
	}
}
