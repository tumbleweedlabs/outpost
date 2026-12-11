package app_test

import (
	"net/http"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/auth"
)

// Isolation cases for the admin-only user, invite and storage operations.
func init() {
	registerIsolationCases(map[isolationOperation]idIsolationCase{
		{http.MethodDelete, adminInvitePath + "/{id}"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				res, body := doJSONReq(t, f.ti, http.MethodPost, adminInvitePath,
					map[string]string{"email": "invite@example.test"}, f.adminCookie, sameOriginHeaders(f.ti))
				assertAccountStatus(t, res, body, http.StatusCreated, "")
				return isolationTarget{id: decodeIsolation[auth.Invite](t, body).ID}
			},
			adminOnly: true,
			allowed:   http.StatusNoContent,
		},
		{http.MethodPost, adminInvitePath + "/{id}/renew"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				res, body := doJSONReq(t, f.ti, http.MethodPost, adminInvitePath,
					map[string]string{"email": "renew-invite@example.test"}, f.adminCookie, sameOriginHeaders(f.ti))
				assertAccountStatus(t, res, body, http.StatusCreated, "")
				return isolationTarget{id: decodeIsolation[auth.Invite](t, body).ID}
			},
			adminOnly: true,
			allowed:   http.StatusCreated,
		},
		{http.MethodPatch, adminUserPath + "/{id}"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				return isolationTarget{id: f.alice.ID, payload: map[string]string{"status": "active"}}
			},
			adminOnly: true,
			allowed:   http.StatusOK,
		},
		{http.MethodGet, adminUserPath + "/{id}/storage"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				return isolationTarget{id: f.alice.ID}
			},
			adminOnly: true,
			allowed:   http.StatusOK,
		},
		{http.MethodPut, adminUserPath + "/{id}/storage"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				user := f.createUser(t, "storage-case")
				return isolationTarget{id: user.ID, payload: map[string]string{"local_root": f.localRoot}}
			},
			adminOnly: true,
			allowed:   http.StatusOK,
		},
		{http.MethodGet, adminUserPath + "/{id}/storage/usage"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				return isolationTarget{id: f.alice.ID}
			},
			adminOnly: true,
			allowed:   http.StatusOK,
		},
		{http.MethodPatch, adminUserPath + "/{id}/storage/usage"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				return isolationTarget{id: f.alice.ID, payload: map[string]int64{"threshold_bytes": 20}}
			},
			adminOnly: true,
			allowed:   http.StatusOK,
		},
		{http.MethodDelete, adminUserPath + "/{id}"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				return isolationTarget{id: f.createUser(t, "spare").ID}
			},
			adminOnly: true,
			allowed:   http.StatusNoContent,
		},
		{http.MethodPost, adminUserPath + "/{id}/reset-links"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				return isolationTarget{id: f.alice.ID, payload: map[string]string{"kind": "password"}}
			},
			adminOnly: true,
			allowed:   http.StatusCreated,
		},
		{http.MethodPost, adminUserPath + "/{id}/share-links/revoke"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				return isolationTarget{id: f.alice.ID}
			},
			adminOnly: true,
			allowed:   http.StatusNoContent,
		},
	})
}
