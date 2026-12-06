package app_test

import (
	"fmt"
	"net/http"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/id"
)

// Cross-Workspace isolation cases for sync connections, collections,
// conflicts and OAuth applications.
func init() {
	registerIsolationCases(map[isolationOperation]idIsolationCase{
		{http.MethodPost, connectionsPath + "/{id}/refresh"}:    {target: subscriptionIsolationTarget, allowed: 202},
		{http.MethodGet, connectionsPath + "/{id}/disconnect"}:  {target: subscriptionIsolationTarget, allowed: 200},
		{http.MethodPost, connectionsPath + "/{id}/disconnect"}: {target: subscriptionIsolationTarget, allowed: 204},
		{http.MethodPost, connectionsPath + "/{id}/reauthorize"}: {target: func(t *testing.T, f isolationFixture) isolationTarget {
			target := davIsolationTarget(t, f)
			target.payload = map[string]string{"username": "alice@provider.test", "password": "replacement"}
			return target
		}, allowed: 202},
		{http.MethodPost, syncCollectionsPath + "/{id}/follow"}:      {target: davCollectionIsolationTarget, allowed: 202},
		{http.MethodGet, syncCollectionsPath + "/{id}/unfollow"}:     {target: davCollectionIsolationTarget, allowed: 200},
		{http.MethodPost, syncCollectionsPath + "/{id}/unfollow"}:    {target: davCollectionIsolationTarget, allowed: 204},
		{http.MethodPost, syncCollectionsPath + "/{id}/allow-empty"}: {target: davCollectionIsolationTarget, allowed: 409},
		{http.MethodPost, connectionsPath + "/{id}/read-only"}: {target: func(t *testing.T, f isolationFixture) isolationTarget {
			target := davIsolationTarget(t, f)
			target.payload = map[string]bool{"read_only": true}
			return target
		}, allowed: 204},
		{http.MethodPost, syncCollectionsPath + "/{id}/read-only"}: {target: func(t *testing.T, f isolationFixture) isolationTarget {
			target := davCollectionIsolationTarget(t, f)
			target.payload = map[string]bool{"read_only": true}
			return target
		}, allowed: 204},
		{http.MethodPost, syncCollectionsPath + "/{id}/dav-exposure"}: {target: func(t *testing.T, f isolationFixture) isolationTarget {
			target := davCollectionIsolationTarget(t, f)
			target.payload = map[string]bool{"dav_exposed": true}
			return target
		}, allowed: 204},
		{http.MethodGet, connectionsPath + "/{id}/conflicts"}:        {target: davIsolationTarget, allowed: 200},
		{http.MethodGet, "/api/v1/sync/conflicts/{id}"}:              {target: syncConflictIsolationTarget, allowed: 200},
		{http.MethodPost, "/api/v1/sync/conflicts/{id}/keep-remote"}: {target: syncConflictIsolationTarget, allowed: 204},
		{http.MethodPost, "/api/v1/sync/conflicts/{id}/overwrite"}: {target: func(t *testing.T, f isolationFixture) isolationTarget {
			target := syncConflictIsolationTarget(t, f)
			target.headers = map[string]string{"If-Match": fmt.Sprintf("%q", target.id+"-1")}
			return target
		}, allowed: 403},
		{http.MethodPost, "/api/v1/sync/conflicts/{id}/duplicate"}: {target: func(t *testing.T, f isolationFixture) isolationTarget {
			target := syncConflictIsolationTarget(t, f)
			target.payload = map[string]string{"target_id": createCalendarHTTP(t, f).ID}
			return target
		}, allowed: 201},
		// The fixture conflict is about an event, so its own Workspace is told
		// to use the event endpoint; another Workspace cannot see it at all.
		{http.MethodPost, "/api/v1/sync/conflicts/{id}/duplicate-contact"}: {target: syncConflictIsolationTarget, allowed: 409},
		{http.MethodPost, connectionsPath + "/{id}/conflicts/keep-remote"}: {target: func(t *testing.T, f isolationFixture) isolationTarget {
			conflict := syncConflictIsolationTarget(t, f)
			var connection string
			if err := f.ti.DB.Reader().QueryRowContext(t.Context(), `SELECT connection_id FROM sync_conflicts WHERE id = ?`, conflict.id).Scan(&connection); err != nil {
				t.Fatal(err)
			}
			return isolationTarget{id: connection, payload: map[string]string{"through_id": conflict.id}}
		}, allowed: 200},
		{http.MethodPost, connectionsPath + "/{id}/conflict-policy"}: {target: func(t *testing.T, f isolationFixture) isolationTarget {
			target := davIsolationTarget(t, f)
			target.payload = map[string]string{"conflict_policy": "remote_wins"}
			return target
		}, allowed: 204},
		{http.MethodPost, connectionsPath + "/{id}/calendars"}: {target: func(t *testing.T, f isolationFixture) isolationTarget {
			target := davIsolationTarget(t, f)
			// Only Google accounts can create calendars, so Alice gets 409.
			target.payload = map[string]string{"name": "Trips"}
			return target
		}, allowed: 409},
		{http.MethodPost, "/api/v1/sync/oauth/authorizations"}: {target: func(t *testing.T, f isolationFixture) isolationTarget {
			target := davIsolationTarget(t, f)
			// A password connection cannot switch to OAuth, so Alice gets 409.
			target.payload = map[string]string{"application_id": oauthAppIsolationTarget(t, f).id, "connection_id": target.id}
			return target
		}, allowed: 409},
		{http.MethodPut, "/api/v1/admin/sync/oauth-applications/{id}"}:    {target: oauthAppIsolationTarget, adminOnly: true, allowed: 200},
		{http.MethodDelete, "/api/v1/admin/sync/oauth-applications/{id}"}: {target: oauthAppIsolationTarget, adminOnly: true, allowed: 204},
	})
}

func subscriptionIsolationTarget(t *testing.T, f isolationFixture) isolationTarget {
	t.Helper()
	job := submitSubscription(t, f, "https://fixture.example.test/feed", "")
	doneFeedJob(t, f, job, "failed")
	for _, connection := range listConnections(t, f, f.aliceCookie) {
		if connection.JobID == job {
			return isolationTarget{id: connection.ID, payload: map[string]int{"expected_events": 0}}
		}
	}
	t.Fatal("subscription not listed")
	return isolationTarget{}
}

// davIsolationTarget connects Alice to a CalDAV account. Its first sync fails
// because the fixture network resolves nothing, which leaves the rows intact.
func davIsolationTarget(t *testing.T, f isolationFixture) isolationTarget {
	t.Helper()
	resp, body := doJSONReq(t, f.ti, http.MethodPost, connectionsPath+"/caldav", map[string]any{
		"provider": "generic", "server_url": "https://dav.example.test/", "username": "alice@provider.test", "password": "secret",
		"calendars": []map[string]string{{"href": "https://dav.example.test/calendars/home/", "name": "Home"}},
	}, f.aliceCookie, sameOriginHeaders(f.ti))
	job := jobOf(t, resp, body)
	awaitSyncJob(t, f, job, "failed")
	for _, connection := range listConnections(t, f, f.aliceCookie) {
		if connection.JobID == job {
			return isolationTarget{id: connection.ID, payload: map[string]int{"expected_events": 0}}
		}
	}
	t.Fatal("CalDAV connection not listed")
	return isolationTarget{}
}

func davCollectionIsolationTarget(t *testing.T, f isolationFixture) isolationTarget {
	t.Helper()
	connection := davIsolationTarget(t, f)
	for _, candidate := range listConnections(t, f, f.aliceCookie) {
		if candidate.ID == connection.id && len(candidate.Collections) == 1 {
			return isolationTarget{id: candidate.Collections[0].ID, payload: map[string]int{"expected_events": 0}}
		}
	}
	t.Fatal("CalDAV collection not listed")
	return isolationTarget{}
}

func oauthAppIsolationTarget(t *testing.T, f isolationFixture) isolationTarget {
	t.Helper()
	stepUpAccount(t, f.ti, f.adminCookie, isolationPassword)
	app := map[string]any{
		"provider": "fastmail", "name": "Fastmail", "authorization_url": "https://login.example.test/authorize",
		"token_url": "https://login.example.test/token", "client_id": "outpost", "scopes": "caldav",
	}
	resp, body := doJSONReq(t, f.ti, http.MethodPost, "/api/v1/admin/sync/oauth-applications", app, f.adminCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, 201, "")
	created := decodeIsolation[httpapi.SyncOAuthApplication](t, body)
	return isolationTarget{id: created.ID, payload: app, headers: map[string]string{"If-Match": created.ETag}}
}

// syncConflictIsolationTarget stores a conflict on a connection Alice owns.
func syncConflictIsolationTarget(t *testing.T, f isolationFixture) isolationTarget {
	t.Helper()
	connection := davCollectionIsolationTarget(t, f)
	conflictID, err := id.New(id.PrefixSyncConflict)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.ti.DB.Writer().ExecContext(t.Context(), `INSERT INTO sync_conflicts
		(id, workspace_id, connection_id, collection_id, href, event_id, summary, reason, local_op, local_ical, created_at)
		SELECT ?, workspace_id, connection_id, id, href || 'x.ics', 'evt_x', 'Conflict', 'rejected', 'put', ?, '2026-11-26T12:00:00.000000Z'
		FROM dav_collections WHERE id = ?`, conflictID, providerEvent("conflict@provider", "Conflict", "20270401"), connection.id); err != nil {
		t.Fatal(err)
	}
	return isolationTarget{id: conflictID}
}
