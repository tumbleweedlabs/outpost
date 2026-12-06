package app_test

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/asn1"
	"encoding/pem"
	"math/big"
	"net"
	"net/http"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/mail/bimi"
)

const (
	mailSenderPhotosAPIPath = "/api/v1/mail/sender-photos"
	bimiTestSVG             = `<svg xmlns="http://www.w3.org/2000/svg" version="1.2" baseProfile="tiny-ps" viewBox="0 0 100 100"><title>Acme Brand</title><rect width="100" height="100" fill="#0b5fff"/><circle cx="50" cy="50" r="30" fill="#ffffff"/></svg>`
	bimiAltTestSVG          = `<svg xmlns="http://www.w3.org/2000/svg" version="1.2" baseProfile="tiny-ps" viewBox="0 0 100 100"><title>Promo Brand</title><rect width="100" height="100" fill="#10b981"/><rect x="25" y="25" width="50" height="50" fill="#ffffff"/></svg>`
)

// Cross-Workspace isolation cases for sender-photo lookup (which accepts
// message_ids in its body) and the message-scoped BIMI logo route.
func init() {
	registerIsolationCases(map[isolationOperation]idIsolationCase{
		{http.MethodPost, mailSenderPhotosAPIPath}: {
			target: func(t *testing.T, f isolationFixture) isolationTarget {
				_, _, msgID := seedAliceMailMessageForIsolation(t, f)
				return isolationTarget{
					id: msgID,
					payload: map[string]any{
						"addresses":   []string{"samira@example.test"},
						"message_ids": []string{msgID},
					},
				}
			},
			allowed: http.StatusOK,
		},
		{http.MethodGet, mailMessagesPath + "/{id}/bimi-logo"}: {
			target:  mailBIMIIsolationTarget,
			allowed: http.StatusOK,
		},
	})
}

func mailBIMIIsolationTarget(t *testing.T, f isolationFixture) isolationTarget {
	t.Helper()
	now := f.ti.Clock.Now().UTC()
	pki := newAppBIMITestPKI(t, now)
	vmcPEM := pki.issueMarkCertPEM(t, now, []string{"brand.example"}, bimi.MarkTypeRegistered, []byte(bimiTestSVG))

	dns := newAppBIMIFakeDNS(map[string][]string{
		"default._bimi.brand.example": {
			"v=BIMI1; l=https://assets.brand.example/logo.svg; a=https://assets.brand.example/vmc.pem",
		},
	})
	fetcher := newAppBIMIFakeFetcher(map[string][]byte{
		"https://assets.brand.example/vmc.pem":  vmcPEM,
		"https://assets.brand.example/logo.svg": []byte(bimiTestSVG),
	})

	prev := f.ti.Mail.BIMIResolver()
	f.ti.Mail.SetBIMIResolver(bimi.NewResolver(bimi.Config{
		DNS:     dns,
		Fetcher: fetcher,
		Roots:   pki.roots,
		Clock:   f.ti.Clock,
	}))
	t.Cleanup(func() { f.ti.Mail.SetBIMIResolver(prev) })

	msgID := seedAliceBIMIMessage(t, f, "brand@brand.example", 1, "")
	allowRemoteImageSenderHTTP(t, f, f.aliceCookie, "brand@brand.example", http.StatusCreated)
	return isolationTarget{id: msgID}
}

func seedAliceBIMIMessage(t *testing.T, f isolationFixture, fromAddr string, dmarcPass int64, selector string) string {
	t.Helper()
	acct := createMailAccountHTTP(t, f, f.aliceCookie, map[string]any{
		"name":          "Alice BIMI Inbox",
		"email":         "alice@example.test",
		"color":         "#3b82f6",
		"imap_host":     "imap.example.test",
		"imap_port":     993,
		"imap_security": "tls",
		"imap_username": "alice@example.test",
		"imap_password": "alice-isolation-password",
	})
	wsID, _ := lookupWorkspaceForMailAccount(t, f, acct.ID)
	raw := []byte("From: Brand <" + fromAddr + ">\r\nTo: alice@example.test\r\nSubject: Brand Update\r\nDate: Mon, 30 Nov 2026 12:00:00 +0000\r\nMessage-ID: <bimi-iso-" + id.MustNew(id.PrefixMessage) + "@brand.example>\r\nContent-Type: text/plain; charset=utf-8\r\n\r\nHello.\r\n")

	bs, err := f.ti.Instance.Mail().BlobStore()
	if err != nil {
		t.Fatalf("BlobStore: %v", err)
	}
	blobMeta, err := bs.Put(wsID, raw)
	if err != nil {
		t.Fatalf("BlobStore.Put: %v", err)
	}

	folderID := id.MustNew(id.PrefixMailFolder)
	messageID := id.MustNew(id.PrefixMessage)
	nowStr := db.FormatTime(f.ti.Clock.Now().UTC())

	if err := f.ti.DB.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		if _, err := q.UpsertMailFolder(ctx, sqlcgen.UpsertMailFolderParams{
			ID: folderID, WorkspaceID: wsID, MailAccountID: acct.ID,
			ImapName: "INBOX", DisplayName: "Inbox", Delimiter: "/", Role: "inbox",
			Uidvalidity: 1, LastSyncedUid: 1, UnreadCount: 1, TotalCount: 1,
			LastSyncedAt: nowStr, CreatedAt: nowStr, UpdatedAt: nowStr,
		}); err != nil {
			return err
		}
		if err := q.UpsertMailBlob(ctx, sqlcgen.UpsertMailBlobParams{
			WorkspaceID: wsID, Sha256: blobMeta.SHA256, RawBytes: blobMeta.RawBytes,
			CompressedBytes: blobMeta.CompressedBytes, LastAccessedAt: nowStr, CreatedAt: nowStr,
		}); err != nil {
			return err
		}
		_, err := q.UpsertMailMessage(ctx, sqlcgen.UpsertMailMessageParams{
			ID: messageID, WorkspaceID: wsID, MailAccountID: acct.ID, FolderID: folderID,
			Uidvalidity: 1, Uid: 1, MessageIDHeader: "bimi-iso@brand.example", ReferencesJson: "[]",
			Subject: "Brand Update", FromName: "Brand", FromAddress: fromAddr,
			FromJson: `[{"name":"Brand","address":"` + fromAddr + `"}]`,
			ToJson:   `[{"address":"alice@example.test"}]`, CcJson: "[]", BccJson: "[]", ReplyToJson: "[]",
			SentAt: nowStr, ReceivedAt: nowStr, SizeBytes: int64(len(raw)),
			FlagsJson: "[]", BodyStructureJson: "{}", AttachmentsJson: "[]",
			RawBlobSha256: blobMeta.SHA256, BodyFetched: 1,
			AuthDmarcPass: dmarcPass, AuthBimiSelector: selector,
			CreatedAt: nowStr, UpdatedAt: nowStr,
		})
		return err
	}); err != nil {
		t.Fatalf("seed alice bimi message: %v", err)
	}
	return messageID
}

type appBIMITestPKI struct {
	rootCert  *x509.Certificate
	rootKey   *ecdsa.PrivateKey
	roots     *x509.CertPool
	interCert *x509.Certificate
	interKey  *ecdsa.PrivateKey
	interPEM  []byte
	serial    atomic.Int64
}

func newAppBIMITestPKI(t *testing.T, base time.Time) *appBIMITestPKI {
	t.Helper()
	rootKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatalf("generate BIMI root key: %v", err)
	}
	rootTmpl := &x509.Certificate{
		SerialNumber: big.NewInt(1),
		Subject: pkix.Name{
			CommonName:   "App Test BIMI MVA Root CA",
			Organization: []string{"Test MVA"},
		},
		NotBefore:             base.Add(-365 * 24 * time.Hour),
		NotAfter:              base.Add(10 * 365 * 24 * time.Hour),
		KeyUsage:              x509.KeyUsageCertSign | x509.KeyUsageCRLSign,
		BasicConstraintsValid: true,
		IsCA:                  true,
		MaxPathLen:            2,
	}
	rootDER, err := x509.CreateCertificate(rand.Reader, rootTmpl, rootTmpl, &rootKey.PublicKey, rootKey)
	if err != nil {
		t.Fatalf("create BIMI root cert: %v", err)
	}
	rootCert, err := x509.ParseCertificate(rootDER)
	if err != nil {
		t.Fatalf("parse BIMI root cert: %v", err)
	}
	roots := x509.NewCertPool()
	roots.AddCert(rootCert)

	interKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatalf("generate BIMI intermediate key: %v", err)
	}
	interTmpl := &x509.Certificate{
		SerialNumber: big.NewInt(2),
		Subject: pkix.Name{
			CommonName:   "App Test BIMI Intermediate CA",
			Organization: []string{"Test MVA"},
		},
		NotBefore:             base.Add(-180 * 24 * time.Hour),
		NotAfter:              base.Add(5 * 365 * 24 * time.Hour),
		KeyUsage:              x509.KeyUsageCertSign | x509.KeyUsageCRLSign,
		BasicConstraintsValid: true,
		IsCA:                  true,
		MaxPathLen:            0,
		MaxPathLenZero:        true,
	}
	interDER, err := x509.CreateCertificate(rand.Reader, interTmpl, rootCert, &interKey.PublicKey, rootKey)
	if err != nil {
		t.Fatalf("create BIMI intermediate cert: %v", err)
	}
	interCert, err := x509.ParseCertificate(interDER)
	if err != nil {
		t.Fatalf("parse BIMI intermediate cert: %v", err)
	}
	interPEM := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: interDER})
	pki := &appBIMITestPKI{
		rootCert:  rootCert,
		rootKey:   rootKey,
		roots:     roots,
		interCert: interCert,
		interKey:  interKey,
		interPEM:  interPEM,
	}
	pki.serial.Store(100)
	return pki
}

func (p *appBIMITestPKI) issueMarkCertPEM(t *testing.T, base time.Time, dnsNames []string, markType bimi.MarkType, svg []byte) []byte {
	t.Helper()
	leafKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatalf("generate BIMI leaf key: %v", err)
	}
	ext, err := bimi.BuildLogotypeExtension(svg, true)
	if err != nil {
		t.Fatalf("build BIMI logotype extension: %v", err)
	}
	leafTmpl := &x509.Certificate{
		SerialNumber: big.NewInt(p.serial.Add(1)),
		Subject: pkix.Name{
			CommonName:   "Brand Mark",
			Organization: []string{"Brand Inc."},
			ExtraNames: []pkix.AttributeTypeAndValue{
				{Type: bimi.OIDMarkType, Value: string(markType)},
			},
		},
		NotBefore:             base.Add(-24 * time.Hour),
		NotAfter:              base.Add(365 * 24 * time.Hour),
		KeyUsage:              x509.KeyUsageDigitalSignature,
		UnknownExtKeyUsage:    []asn1.ObjectIdentifier{bimi.OIDExtKeyUsageBIMI},
		BasicConstraintsValid: true,
		DNSNames:              dnsNames,
		ExtraExtensions:       []pkix.Extension{ext},
	}
	leafDER, err := x509.CreateCertificate(rand.Reader, leafTmpl, p.interCert, &leafKey.PublicKey, p.interKey)
	if err != nil {
		t.Fatalf("create BIMI leaf cert: %v", err)
	}
	leafPEM := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: leafDER})
	return append(leafPEM, p.interPEM...)
}

type appBIMIFakeDNS struct {
	mu      sync.Mutex
	records map[string][]string
	calls   atomic.Int64
}

func newAppBIMIFakeDNS(records map[string][]string) *appBIMIFakeDNS {
	cp := make(map[string][]string, len(records))
	for k, v := range records {
		cp[k] = append([]string(nil), v...)
	}
	return &appBIMIFakeDNS{records: cp}
}

func (d *appBIMIFakeDNS) LookupTXT(ctx context.Context, name string) ([]string, error) {
	d.calls.Add(1)
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	d.mu.Lock()
	defer d.mu.Unlock()
	if txts, ok := d.records[name]; ok {
		return append([]string(nil), txts...), nil
	}
	return nil, &net.DNSError{Err: "no such host", Name: name, IsNotFound: true}
}

type appBIMIFakeFetcher struct {
	mu        sync.Mutex
	responses map[string][]byte
	calls     atomic.Int64
}

func newAppBIMIFakeFetcher(responses map[string][]byte) *appBIMIFakeFetcher {
	cp := make(map[string][]byte, len(responses))
	for k, v := range responses {
		cp[k] = append([]byte(nil), v...)
	}
	return &appBIMIFakeFetcher{responses: cp}
}

func (f *appBIMIFakeFetcher) Fetch(ctx context.Context, rawURL string, maxBytes int64) ([]byte, string, error) {
	f.calls.Add(1)
	if err := ctx.Err(); err != nil {
		return nil, "", err
	}
	f.mu.Lock()
	body, ok := f.responses[rawURL]
	f.mu.Unlock()
	if !ok {
		return nil, "", bimi.ErrFetchUnavailable
	}
	if int64(len(body)) > maxBytes {
		return nil, "", bimi.ErrFetchTooLarge
	}
	return append([]byte(nil), body...), "", nil
}
