package app_test

import (
	"crypto/ecdh"
	"crypto/rand"
	"encoding/base64"
	"io"
	"net/http"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/webpush"
)

const (
	pushVAPIDKeyPath      = "/api/v1/push/vapid-key"
	pushSubscriptionsPath = "/api/v1/push/subscriptions"
	pushNotificationsPath = "/api/v1/push/notifications"
)

// Cross-Workspace isolation cases for Web Push subscriptions and notification detail fetches.
func init() {
	registerIsolationCases(map[isolationOperation]idIsolationCase{
		{http.MethodDelete, pushSubscriptionsPath + "/{id}"}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				sub, _, _ := createTestPushSubscriptionHTTP(t, f.ti, f.aliceCookie, "https://fcm.googleapis.com/fcm/send/isolation-"+t.Name(), "Alice Chrome")
				return isolationTarget{
					id: sub.ID,
					assertUnchanged: func(t *testing.T) {
						items := listPushSubscriptionsHTTP(t, f.ti, f.aliceCookie)
						found := false
						for _, item := range items {
							if item.ID == sub.ID {
								found = true
								break
							}
						}
						if !found {
							t.Fatalf("cross-Workspace delete removed Alice's subscription %q", sub.ID)
						}
					},
				}
			},
			allowed: http.StatusNoContent,
		},
		{http.MethodGet, pushNotificationsPath + "/{id}"}: {
			target:  calendarEventIsolationTarget,
			allowed: http.StatusOK,
		},
	})
}

func generateTestPushKeys(t *testing.T) (*ecdh.PrivateKey, []byte, string, string) {
	t.Helper()
	uaPriv, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("generate P-256 subscriber key: %v", err)
	}
	authSecret := make([]byte, 16)
	if _, err := io.ReadFull(rand.Reader, authSecret); err != nil {
		t.Fatalf("generate auth secret: %v", err)
	}
	p256dh := base64.RawURLEncoding.EncodeToString(uaPriv.PublicKey().Bytes())
	auth := base64.RawURLEncoding.EncodeToString(authSecret)
	return uaPriv, authSecret, p256dh, auth
}

func createTestPushSubscriptionHTTP(t *testing.T, ti *testutilInstance, cookie *http.Cookie, endpoint, label string) (webpush.Subscription, *ecdh.PrivateKey, []byte) {
	t.Helper()
	uaPriv, authSecret, p256dh, auth := generateTestPushKeys(t)
	resp, body := doJSONReq(t, ti, http.MethodPost, pushSubscriptionsPath, map[string]any{
		"endpoint":     endpoint,
		"p256dh":       p256dh,
		"auth":         auth,
		"device_label": label,
	}, cookie, sameOriginHeaders(ti))
	assertAccountStatus(t, resp, body, http.StatusCreated, "")
	return decodeIsolation[webpush.Subscription](t, body), uaPriv, authSecret
}

func listPushSubscriptionsHTTP(t *testing.T, ti *testutilInstance, cookie *http.Cookie) []webpush.Subscription {
	t.Helper()
	resp, body := doJSONReq(t, ti, http.MethodGet, pushSubscriptionsPath, nil, cookie, nil)
	assertAccountStatus(t, resp, body, http.StatusOK, "")
	var payload struct {
		Items []webpush.Subscription `json:"items"`
	}
	payload = decodeIsolation[struct {
		Items []webpush.Subscription `json:"items"`
	}](t, body)
	return payload.Items
}
