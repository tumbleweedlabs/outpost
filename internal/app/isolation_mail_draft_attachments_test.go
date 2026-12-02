package app_test

import (
	"net/http"
	"net/url"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/mail"
)

// Cross-Workspace isolation cases for a draft's files and inline images.
func init() {
	registerIsolationCases(map[isolationOperation]idIsolationCase{
		{http.MethodPost, mailDraftsPath + "/{id}/attachments"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				t.Helper()
				target := mailDraftIsolationTarget(t, f)
				target.payload = rawRequestBody{contentType: "text/plain", bytes: []byte("planted")}
				target.query = url.Values{"name": {"planted.txt"}}
				return target
			},
			allowed: http.StatusCreated,
		},
		{http.MethodGet, mailDraftsPath + "/{id}/attachments/{attachment_id}"}: {
			target:  mailDraftAttachmentIsolationTarget,
			allowed: http.StatusOK,
		},
	})
}

// mailDraftAttachmentIsolationTarget stores a file on one of Alice's drafts.
func mailDraftAttachmentIsolationTarget(t *testing.T, f isolationFixture) isolationTarget {
	t.Helper()
	draft := mailDraftIsolationTarget(t, f)
	resp, body := doJSONReq(t, f.ti, http.MethodPost, mailDraftsPath+"/"+draft.id+"/attachments?name=secret.txt",
		rawRequestBody{contentType: "text/plain", bytes: []byte("Alice's secret")}, f.aliceCookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, http.StatusCreated, "")
	att := decodeIsolation[mail.MailDraftAttachment](t, body)
	return isolationTarget{id: draft.id, pathParams: map[string]string{"attachment_id": att.ID}}
}
