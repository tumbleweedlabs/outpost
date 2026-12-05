package bimi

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
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

const validSampleSVG = `<svg xmlns="http://www.w3.org/2000/svg" version="1.2" baseProfile="tiny-ps" viewBox="0 0 100 100"><title>Example Brand</title><rect width="100" height="100" fill="#0b5fff"/><circle cx="50" cy="50" r="30" fill="#ffffff"/></svg>`

const alternateSampleSVG = `<svg xmlns="http://www.w3.org/2000/svg" version="1.2" baseProfile="tiny-ps" viewBox="0 0 100 100"><title>Other Brand</title><rect width="100" height="100" fill="#111111"/><circle cx="50" cy="50" r="20" fill="#ffcc00"/></svg>`

var fixtureBaseTime = time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC)

type testPKI struct {
	rootCert      *x509.Certificate
	rootKey       *ecdsa.PrivateKey
	rootPEM       []byte
	roots         *x509.CertPool
	interCert     *x509.Certificate
	interKey      *ecdsa.PrivateKey
	interPEM      []byte
	serialCounter int64
}

type interOptions struct {
	notBefore          time.Time
	notAfter           time.Time
	extKeyUsage        []x509.ExtKeyUsage
	unknownExtKeyUsage []asn1.ObjectIdentifier
}

func newTestPKI(t *testing.T, opts ...interOptions) *testPKI {
	t.Helper()
	var iopt interOptions
	if len(opts) > 0 {
		iopt = opts[0]
	}

	rootKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatalf("generate root key: %v", err)
	}
	rootTmpl := &x509.Certificate{
		SerialNumber: big.NewInt(1),
		Subject: pkix.Name{
			CommonName:   "Test BIMI MVA Root CA",
			Organization: []string{"Test MVA"},
		},
		NotBefore:             fixtureBaseTime.Add(-365 * 24 * time.Hour),
		NotAfter:              fixtureBaseTime.Add(10 * 365 * 24 * time.Hour),
		KeyUsage:              x509.KeyUsageCertSign | x509.KeyUsageCRLSign,
		BasicConstraintsValid: true,
		IsCA:                  true,
		MaxPathLen:            2,
	}
	rootDER, err := x509.CreateCertificate(rand.Reader, rootTmpl, rootTmpl, &rootKey.PublicKey, rootKey)
	if err != nil {
		t.Fatalf("create root cert: %v", err)
	}
	rootCert, err := x509.ParseCertificate(rootDER)
	if err != nil {
		t.Fatalf("parse root cert: %v", err)
	}
	rootPEM := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: rootDER})
	roots := x509.NewCertPool()
	roots.AddCert(rootCert)

	interKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatalf("generate intermediate key: %v", err)
	}
	interNB := iopt.notBefore
	if interNB.IsZero() {
		interNB = fixtureBaseTime.Add(-180 * 24 * time.Hour)
	}
	interNA := iopt.notAfter
	if interNA.IsZero() {
		interNA = fixtureBaseTime.Add(5 * 365 * 24 * time.Hour)
	}
	interTmpl := &x509.Certificate{
		SerialNumber: big.NewInt(2),
		Subject: pkix.Name{
			CommonName:   "Test BIMI Intermediate CA",
			Organization: []string{"Test MVA"},
		},
		NotBefore:             interNB,
		NotAfter:              interNA,
		KeyUsage:              x509.KeyUsageCertSign | x509.KeyUsageCRLSign,
		ExtKeyUsage:           iopt.extKeyUsage,
		UnknownExtKeyUsage:    iopt.unknownExtKeyUsage,
		BasicConstraintsValid: true,
		IsCA:                  true,
		MaxPathLen:            0,
		MaxPathLenZero:        true,
	}
	interDER, err := x509.CreateCertificate(rand.Reader, interTmpl, rootCert, &interKey.PublicKey, rootKey)
	if err != nil {
		t.Fatalf("create intermediate cert: %v", err)
	}
	interCert, err := x509.ParseCertificate(interDER)
	if err != nil {
		t.Fatalf("parse intermediate cert: %v", err)
	}
	interPEM := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: interDER})

	return &testPKI{
		rootCert:      rootCert,
		rootKey:       rootKey,
		rootPEM:       rootPEM,
		roots:         roots,
		interCert:     interCert,
		interKey:      interKey,
		interPEM:      interPEM,
		serialCounter: 100,
	}
}

type leafOptions struct {
	dnsNames         []string
	ipAddresses      []net.IP
	markType         MarkType
	omitMarkType     bool
	extraMarkTypes   []string
	omitBIMIEKU      bool
	extKeyUsages     []x509.ExtKeyUsage
	svg              []byte
	compressSVG      bool
	omitLogotype     bool
	customLogotype   *pkix.Extension
	extraExtensions  []pkix.Extension
	notBefore        time.Time
	notAfter         time.Time
	isCA             bool
	omitIntermediate bool
	includeRootInPEM bool
}

func (p *testPKI) issueLeaf(t *testing.T, opts leafOptions) (*x509.Certificate, *x509.CertPool, []byte) {
	t.Helper()
	leafKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatalf("generate leaf key: %v", err)
	}
	p.serialCounter++

	nb := opts.notBefore
	if nb.IsZero() {
		nb = fixtureBaseTime.Add(-24 * time.Hour)
	}
	na := opts.notAfter
	if na.IsZero() {
		na = fixtureBaseTime.Add(365 * 24 * time.Hour)
	}

	var extraNames []pkix.AttributeTypeAndValue
	if !opts.omitMarkType {
		mt := opts.markType
		if mt == "" {
			mt = MarkTypeRegistered
		}
		extraNames = append(extraNames, pkix.AttributeTypeAndValue{
			Type:  OIDMarkType,
			Value: string(mt),
		})
	}
	for _, em := range opts.extraMarkTypes {
		extraNames = append(extraNames, pkix.AttributeTypeAndValue{
			Type:  OIDMarkType,
			Value: em,
		})
	}

	var unknownEKUs []asn1.ObjectIdentifier
	if !opts.omitBIMIEKU {
		unknownEKUs = append(unknownEKUs, OIDExtKeyUsageBIMI)
	}

	var exts []pkix.Extension
	if opts.customLogotype != nil {
		exts = append(exts, *opts.customLogotype)
	} else if !opts.omitLogotype {
		svg := opts.svg
		if svg == nil {
			svg = []byte(validSampleSVG)
		}
		ext, err := BuildLogotypeExtension(svg, opts.compressSVG)
		if err != nil {
			t.Fatalf("build logotype extension: %v", err)
		}
		exts = append(exts, ext)
	}
	exts = append(exts, opts.extraExtensions...)

	dnsNames := opts.dnsNames
	if dnsNames == nil {
		dnsNames = []string{"example.com"}
	}

	leafTmpl := &x509.Certificate{
		SerialNumber: big.NewInt(p.serialCounter),
		Subject: pkix.Name{
			CommonName:   "Example Brand",
			Organization: []string{"Example Brand Inc."},
			ExtraNames:   extraNames,
		},
		NotBefore:             nb,
		NotAfter:              na,
		KeyUsage:              x509.KeyUsageDigitalSignature,
		ExtKeyUsage:           opts.extKeyUsages,
		UnknownExtKeyUsage:    unknownEKUs,
		BasicConstraintsValid: true,
		IsCA:                  opts.isCA,
		DNSNames:              dnsNames,
		IPAddresses:           opts.ipAddresses,
		ExtraExtensions:       exts,
	}

	leafDER, err := x509.CreateCertificate(rand.Reader, leafTmpl, p.interCert, &leafKey.PublicKey, p.interKey)
	if err != nil {
		t.Fatalf("create leaf cert: %v", err)
	}
	leafCert, err := x509.ParseCertificate(leafDER)
	if err != nil {
		t.Fatalf("parse leaf cert: %v", err)
	}
	leafPEM := pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: leafDER})

	intermediates := x509.NewCertPool()
	var chainPEM []byte
	chainPEM = append(chainPEM, leafPEM...)
	if !opts.omitIntermediate {
		intermediates.AddCert(p.interCert)
		chainPEM = append(chainPEM, p.interPEM...)
	}
	if opts.includeRootInPEM {
		chainPEM = append(chainPEM, p.rootPEM...)
	}
	return leafCert, intermediates, chainPEM
}

type fakeDNS struct {
	mu      sync.Mutex
	records map[string][]string
	errs    map[string]error
	calls   atomic.Int64
	hook    func(ctx context.Context, name string)
}

func newFakeDNS(records map[string][]string) *fakeDNS {
	cp := make(map[string][]string, len(records))
	for k, v := range records {
		cp[k] = append([]string(nil), v...)
	}
	return &fakeDNS{records: cp, errs: make(map[string]error)}
}

func (f *fakeDNS) LookupTXT(ctx context.Context, name string) ([]string, error) {
	f.calls.Add(1)
	if f.hook != nil {
		f.hook(ctx, name)
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	if err, ok := f.errs[name]; ok {
		return nil, err
	}
	txts, ok := f.records[name]
	if !ok {
		return nil, &net.DNSError{Err: "no such host", Name: name, IsNotFound: true}
	}
	return append([]string(nil), txts...), nil
}

type fakeResponse struct {
	body        []byte
	contentType string
	err         error
}

type fakeFetcher struct {
	mu        sync.Mutex
	responses map[string]fakeResponse
	calls     atomic.Int64
	hook      func(ctx context.Context, rawURL string)
}

func newFakeFetcher(responses map[string]fakeResponse) *fakeFetcher {
	cp := make(map[string]fakeResponse, len(responses))
	for k, v := range responses {
		cp[k] = v
	}
	return &fakeFetcher{responses: cp}
}

func (f *fakeFetcher) Fetch(ctx context.Context, rawURL string, maxBytes int64) ([]byte, string, error) {
	f.calls.Add(1)
	if f.hook != nil {
		f.hook(ctx, rawURL)
	}
	if err := ctx.Err(); err != nil {
		return nil, "", err
	}
	f.mu.Lock()
	resp, ok := f.responses[rawURL]
	f.mu.Unlock()
	if !ok {
		return nil, "", ErrFetchUnavailable
	}
	if resp.err != nil {
		return nil, "", resp.err
	}
	if int64(len(resp.body)) > maxBytes {
		return nil, "", ErrFetchTooLarge
	}
	return append([]byte(nil), resp.body...), resp.contentType, nil
}
