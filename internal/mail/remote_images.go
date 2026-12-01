package mail

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"net/mail"
	"net/url"
	"strings"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/mail/imageproxy"
	"github.com/tumbleweedlabs/outpost/internal/outbound"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
)

// ErrRemoteImageSenderNotFound is returned when an allowed sender does not
// exist in the Workspace.
var ErrRemoteImageSenderNotFound = errors.New("Allowed sender not found.")

// ErrInvalidSenderAddress is returned for an address that is not a plain
// email address.
var ErrInvalidSenderAddress = errors.New("Enter a valid email address.")

// ErrRemoteImageProxyOff is returned by the proxy while the Admin has
// switched it off.
var ErrRemoteImageProxyOff = errors.New("The image proxy is switched off on this Instance.")

// proxyCSP is the message policy when remote images load through the
// Instance's proxy: the frame may load images from Outpost itself and
// nowhere else on the network.
const proxyCSP = "default-src 'none'; img-src data: 'self'; style-src 'unsafe-inline'; font-src 'none'; " +
	"script-src 'none'; object-src 'none'; frame-src 'none'; child-src 'none'; connect-src 'none'; " +
	"media-src 'none'; manifest-src 'none'; worker-src 'none'; form-action 'none'; base-uri 'none'"

// directCSP is the message policy when the Admin has switched the proxy off
// and remote images load straight from the sender's servers.
const directCSP = "default-src 'none'; img-src data: https: http:; style-src 'unsafe-inline'; font-src 'none'; " +
	"script-src 'none'; object-src 'none'; frame-src 'none'; child-src 'none'; connect-src 'none'; " +
	"media-src 'none'; manifest-src 'none'; worker-src 'none'; form-action 'none'; base-uri 'none'"

// MailRemoteImageSenderResource is a sender whose remote images always load.
type MailRemoteImageSenderResource struct {
	ID        string `json:"id" doc:"Allowed sender identifier (msa_...)."`
	Address   string `json:"address" doc:"Sender email address, lowercased."`
	CreatedAt string `json:"created_at" doc:"When the sender was allowed (RFC 3339)."`
}

func remoteImageSenderFromRow(r sqlcgen.MailRemoteImageSender) MailRemoteImageSenderResource {
	return MailRemoteImageSenderResource{ID: r.ID, Address: r.Address, CreatedAt: r.CreatedAt}
}

// normalizeSenderAddress lowercases a bare email address, or returns "" when
// raw is not one.
func normalizeSenderAddress(raw string) string {
	raw = strings.TrimSpace(raw)
	if raw == "" || len(raw) > 320 {
		return ""
	}
	addr, err := mail.ParseAddress(raw)
	if err != nil || addr.Name != "" || addr.Address != raw {
		return ""
	}
	return strings.ToLower(addr.Address)
}

// ListRemoteImageSenders lists the Workspace's allowed senders.
func (s *Service) ListRemoteImageSenders(ctx context.Context, workspaceID, after string, limit int) (pagination.Page[MailRemoteImageSenderResource], error) {
	if limit <= 0 {
		limit = 50
	}
	if limit > 200 {
		limit = 200
	}
	var afterID string
	if after != "" {
		cursor, err := pagination.DecodeCursor(after)
		if err != nil || !id.IsValid(id.PrefixMailSenderAllow, cursor.ID) {
			return pagination.Page[MailRemoteImageSenderResource]{}, fmt.Errorf("%w: invalid pagination cursor", ErrInvalidAccount)
		}
		afterID = cursor.ID
	}
	rows, err := s.store.Queries().ListMailRemoteImageSenders(ctx, sqlcgen.ListMailRemoteImageSendersParams{
		WorkspaceID: workspaceID,
		AfterID:     afterID,
		PageSize:    int64(limit + 1),
	})
	if err != nil {
		return pagination.Page[MailRemoteImageSenderResource]{}, err
	}
	items := make([]MailRemoteImageSenderResource, 0, len(rows))
	for _, r := range rows {
		items = append(items, remoteImageSenderFromRow(r))
	}
	return pagination.BuildPage(items, limit, func(a MailRemoteImageSenderResource) pagination.Cursor {
		return pagination.Cursor{Timestamp: a.CreatedAt, ID: a.ID}
	})
}

// AllowRemoteImageSender adds address to the Workspace's allowed senders. It
// returns the stored row and whether it was newly added.
func (s *Service) AllowRemoteImageSender(ctx context.Context, workspaceID, address string) (MailRemoteImageSenderResource, bool, error) {
	addr := normalizeSenderAddress(address)
	if addr == "" {
		return MailRemoteImageSenderResource{}, false, ErrInvalidSenderAddress
	}
	newID, err := id.New(id.PrefixMailSenderAllow)
	if err != nil {
		return MailRemoteImageSenderResource{}, false, err
	}
	var row sqlcgen.MailRemoteImageSender
	err = s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := q.InsertMailRemoteImageSender(ctx, sqlcgen.InsertMailRemoteImageSenderParams{
			ID:          newID,
			WorkspaceID: workspaceID,
			Address:     addr,
			CreatedAt:   db.FormatTime(s.clock.Now().UTC()),
		}); err != nil {
			return err
		}
		row, err = q.GetMailRemoteImageSenderByAddress(ctx, sqlcgen.GetMailRemoteImageSenderByAddressParams{
			WorkspaceID: workspaceID,
			Address:     addr,
		})
		return err
	})
	if err != nil {
		return MailRemoteImageSenderResource{}, false, err
	}
	return remoteImageSenderFromRow(row), row.ID == newID, nil
}

// DeleteRemoteImageSender removes an allowed sender from the Workspace.
func (s *Service) DeleteRemoteImageSender(ctx context.Context, workspaceID, senderID string) error {
	if !id.IsValid(id.PrefixMailSenderAllow, senderID) {
		return ErrRemoteImageSenderNotFound
	}
	n, err := s.store.WriteQueries().DeleteMailRemoteImageSender(ctx, sqlcgen.DeleteMailRemoteImageSenderParams{
		WorkspaceID: workspaceID,
		ID:          senderID,
	})
	if err != nil {
		return err
	}
	if n == 0 {
		return ErrRemoteImageSenderNotFound
	}
	return nil
}

// senderAlwaysLoads reports whether address is on the Workspace's allowed
// senders.
func (s *Service) senderAlwaysLoads(ctx context.Context, workspaceID, address string) (bool, error) {
	if address == "" {
		return false, nil
	}
	_, err := s.store.Queries().GetMailRemoteImageSenderByAddress(ctx, sqlcgen.GetMailRemoteImageSenderByAddressParams{
		WorkspaceID: workspaceID,
		Address:     address,
	})
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	return err == nil, err
}

// remoteImageProxyOn reports whether the Admin leaves the image proxy on.
func (s *Service) remoteImageProxyOn() bool {
	if s.config == nil {
		return true
	}
	cfg := s.config()
	return cfg == nil || cfg.MailRemoteImageProxy
}

// imageSigner returns the signer for proxy URLs, keyed from the Instance
// Master Key.
func (s *Service) imageSigner() (imageproxy.Signer, error) {
	if s.crypto == nil {
		return imageproxy.Signer{}, errors.New("mail: crypto unavailable")
	}
	key, err := s.crypto.Ring().DeriveSubkey("", "outpost mail image proxy v1", 32)
	if err != nil {
		return imageproxy.Signer{}, err
	}
	return imageproxy.NewSigner(key)
}

// remoteImageRewrite returns the sanitizer options that let remote images
// through: rewritten to signed proxy URLs, or left as they are when the
// Admin has switched the proxy off. An address the outbound policy refuses
// outright stays blocked either way.
func (s *Service) remoteImageRewrite() (func(string) (string, bool), string, error) {
	if !s.remoteImageProxyOn() {
		return func(raw string) (string, bool) {
			return imageproxy.CleanURL(raw)
		}, directCSP, nil
	}
	signer, err := s.imageSigner()
	if err != nil {
		return nil, "", err
	}
	now := s.clock.Now()
	return func(raw string) (string, bool) {
		clean, ok := imageproxy.CleanURL(raw)
		if !ok {
			return "", false
		}
		return signer.URL(clean, now), true
	}, proxyCSP, nil
}

// remoteImageSlots is how many proxied images the Instance fetches and holds
// at once. With imageproxy.MaxBytes each, the proxy never holds more than
// 128 MiB of images however many readers open mail together.
const remoteImageSlots = 16

// acquireImageSlot waits for one of the Instance's image slots, or for ctx
// to end. The caller calls release once it no longer holds the image.
func (s *Service) acquireImageSlot(ctx context.Context) (release func(), err error) {
	select {
	case s.imageSlots <- struct{}{}:
		return func() { <-s.imageSlots }, nil
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

// FetchRemoteImage checks a proxy URL's query and fetches the image it
// names through the Instance outbound policy, with no private origins
// approved. On success the image holds one of the Instance's image slots
// until the caller calls release.
func (s *Service) FetchRemoteImage(ctx context.Context, q url.Values) (img imageproxy.Image, release func(), err error) {
	if !s.remoteImageProxyOn() {
		return imageproxy.Image{}, nil, ErrRemoteImageProxyOff
	}
	signer, err := s.imageSigner()
	if err != nil {
		return imageproxy.Image{}, nil, err
	}
	remote, err := signer.Verify(q, s.clock.Now())
	if err != nil {
		return imageproxy.Image{}, nil, err
	}
	release, err = s.acquireImageSlot(ctx)
	if err != nil {
		return imageproxy.Image{}, nil, imageproxy.ErrUnavailable
	}
	img, err = imageproxy.Fetcher{
		Policy:  outbound.Policy{Network: s.providerNetwork},
		Timeout: s.remoteImageTimeout,
	}.Fetch(ctx, remote)
	if err != nil {
		release()
		return imageproxy.Image{}, nil, err
	}
	return img, release, nil
}
