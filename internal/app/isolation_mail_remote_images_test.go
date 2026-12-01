package app_test

import (
	"net/http"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/mail"
)

const mailRemoteImageSendersPath = "/api/v1/mail/remote-image-senders"

// Cross-Workspace isolation case for the senders whose remote images always
// load.
func init() {
	registerIsolationCases(map[isolationOperation]idIsolationCase{
		{http.MethodDelete, mailRemoteImageSendersPath + "/{id}"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				sender := allowRemoteImageSenderHTTP(t, f, f.aliceCookie, "samira@example.test", http.StatusCreated)
				return isolationTarget{id: sender.ID, assertUnchanged: func(t *testing.T) {
					t.Helper()
					if !listsRemoteImageSender(t, f, f.aliceCookie, sender.ID) {
						t.Fatal("a denied request removed Alice's allowed sender")
					}
				}}
			},
			allowed: http.StatusNoContent,
		},
	})
}

func allowRemoteImageSenderHTTP(t *testing.T, f isolationFixture, cookie *http.Cookie, address string, status int) mail.MailRemoteImageSenderResource {
	t.Helper()
	resp, body := doJSONReq(t, f.ti, http.MethodPost, mailRemoteImageSendersPath,
		map[string]string{"address": address}, cookie, sameOriginHeaders(f.ti))
	assertAccountStatus(t, resp, body, status, "")
	return decodeIsolation[mail.MailRemoteImageSenderResource](t, body)
}

func listsRemoteImageSender(t *testing.T, f isolationFixture, cookie *http.Cookie, senderID string) bool {
	t.Helper()
	resp, body := doJSONReq(t, f.ti, http.MethodGet, mailRemoteImageSendersPath, nil, cookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	page := decodeIsolation[struct {
		Items []mail.MailRemoteImageSenderResource `json:"items"`
	}](t, body)
	for _, item := range page.Items {
		if item.ID == senderID {
			return true
		}
	}
	return false
}
