package auth

import (
	"context"
	"strings"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
)

func isMissingPushSubscriptionsTable(err error) bool {
	return err != nil && strings.Contains(err.Error(), "no such table: push_subscriptions")
}

func deletePushSubscriptionsForSessionTx(ctx context.Context, q *sqlcgen.Queries, userID, sessionID string) error {
	if sessionID == "" {
		return nil
	}
	_, err := q.DeletePushSubscriptionsBySession(ctx, sqlcgen.DeletePushSubscriptionsBySessionParams{
		UserID:    userID,
		SessionID: sessionID,
	})
	if isMissingPushSubscriptionsTable(err) {
		return nil
	}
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
	if isMissingPushSubscriptionsTable(err) {
		return nil
	}
	return err
}

func deletePushSubscriptionsForUserTx(ctx context.Context, q *sqlcgen.Queries, userID string) error {
	_, err := q.DeletePushSubscriptionsForUser(ctx, userID)
	if isMissingPushSubscriptionsTable(err) {
		return nil
	}
	return err
}
