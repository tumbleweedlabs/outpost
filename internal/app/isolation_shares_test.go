package app_test

import (
	"net/http"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/shares"
)

// Cross-Workspace isolation cases for Share Links.
func init() {
	registerIsolationCases(map[isolationOperation]idIsolationCase{
		{http.MethodPost, sharesAPIPath}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				file := seedDownloadFile(t, f, "Share create.txt", "private")
				return isolationTarget{id: file.ID, payload: map[string]string{"item_id": file.ID, "label": "Private share"}}
			},
			allowed: http.StatusCreated,
		},
		{http.MethodGet, sharesAPIPath}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				file := seedDownloadFile(t, f, "Share list.txt", "private")
				return isolationTarget{id: file.ID}
			},
			queryID: "item_id",
			allowed: http.StatusOK,
		},
		{http.MethodGet, sharesAPIPath + "/{id}"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				link := createShareLinkForTest(t, f, seedDownloadFile(t, f, "Share get.txt", "private").ID, "Get share")
				return isolationTarget{id: link.ID}
			},
			allowed: http.StatusOK,
		},
		{http.MethodPost, sharesAPIPath + "/{id}/password/reveal"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				file := seedDownloadFile(t, f, "Share password.txt", "private")
				res, raw := doJSONReq(t, f.ti, http.MethodPost, sharesAPIPath, map[string]string{
					"item_id": file.ID, "password": "an owner-only password",
				}, f.aliceCookie, sameOriginHeaders(f.ti))
				assertAccountStatus(t, res, raw, http.StatusCreated, "")
				return isolationTarget{id: decodeIsolation[shares.ShareLink](t, raw).ID}
			},
			allowed: http.StatusOK,
		},
		{http.MethodPatch, sharesAPIPath + "/{id}"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				link := createShareLinkForTest(t, f, seedDownloadFile(t, f, "Share patch.txt", "private").ID, "Before edit")
				return isolationTarget{
					id:      link.ID,
					payload: map[string]string{"label": "After edit", "password": "an owner-only password"},
					assertUnchanged: func(t *testing.T) {
						got := getShareLinkForTest(t, f.ti, f.aliceCookie, link.ID)
						if got.Label != "Before edit" || got.PasswordProtected {
							t.Fatalf("denied PATCH modified Alice's Share Link: %+v", got)
						}
					},
				}
			},
			allowed: http.StatusOK,
		},
		{http.MethodDelete, sharesAPIPath + "/{id}"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				link := createShareLinkForTest(t, f, seedDownloadFile(t, f, "Share revoke.txt", "private").ID, "Before revoke")
				return isolationTarget{
					id: link.ID,
					assertUnchanged: func(t *testing.T) {
						got := getShareLinkForTest(t, f.ti, f.aliceCookie, link.ID)
						if got.Status != shares.StatusActive {
							t.Fatalf("denied DELETE revoked Alice's Share Link: %+v", got)
						}
					},
				}
			},
			allowed: http.StatusNoContent,
		},
	})
}
