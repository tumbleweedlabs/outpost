package app_test

import (
	"net/http"
	"net/url"
	"testing"
)

// Cross-Workspace isolation case for the reply seed: another User can never
// read a message by asking to reply to it.
func init() {
	registerIsolationCases(map[isolationOperation]idIsolationCase{
		{http.MethodGet, mailMessagesPath + "/{id}/reply-seed"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				target := htmlMailMessageIsolationTarget(t, f)
				target.query = url.Values{"kind": {"reply_all"}}
				return target
			},
			allowed: http.StatusOK,
		},
	})
}
