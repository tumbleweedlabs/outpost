package auth

import (
	"context"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
)

func deletePushSubscriptionsForSessionTx(ctx context.Context, q *sqlcgen.Queries, userID, sessionID string) error {
	if sessionID == "" {
		return nil
	}
	_, err := q.DeletePushSubscriptionsBySession(ctx, sqlcgen.DeletePushSubscriptionsBySessionParams{
		UserID:    userID,
		SessionID: sessionID,
	})
	return err
}

func deleteOtherPushSubscriptionsTx(ctx context.Context, q *sqlcgen.Queries, userID, keepSessionID string) error {
	if keepSessionID == "" {
		return nil
	}
	_, err := q.DeleteOtherPushSubscriptionsForUser(ctx, sqlcgen.DeleteOtherPushSubscriptionsForUserParams{
		UserID:    userID,
		SessionID: keepSessionID,
	})
	return err
}

func deletePushSubscriptionsForUserTx(ctx context.Context, q *sqlcgen.Queries, userID string) error {
	_, err := q.DeletePushSubscriptionsForUser(ctx, userID)
	return err
}
