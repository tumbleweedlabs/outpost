// Package bimi implements Brand Indicators for Message Identification (BIMI):
// DNS assertion record lookup, VMC/CMC mark certificate chain validation,
// RFC 3709 / RFC 9399 logotype extraction and SVG matching, SVG Tiny P/S
// safety checks, SSRF-hardened fetching, and per-domain caching.
//
// Outpost only displays a BIMI logo when it is backed by a valid VMC or CMC
// chained to a trusted Mark Verifying Authority (MVA) root; self-asserted
// logos without a certificate are rejected.
package bimi

import (
	"crypto/x509"
	_ "embed"
	"encoding/pem"
	"sync"
)

//go:embed roots.pem
var defaultRootsPEM []byte

var (
	defaultRootsOnce sync.Once
	defaultRootsPool *x509.CertPool
	defaultRootCount int
)

func loadDefaultRoots() {
	pool := x509.NewCertPool()
	rest := defaultRootsPEM
	count := 0
	for len(rest) > 0 {
		var block *pem.Block
		block, rest = pem.Decode(rest)
		if block == nil {
			break
		}
		if block.Type != "CERTIFICATE" {
			continue
		}
		cert, err := x509.ParseCertificate(block.Bytes)
		if err != nil {
			panic("bimi: embedded roots.pem contains invalid certificate: " + err.Error())
		}
		pool.AddCert(cert)
		count++
	}
	if count == 0 {
		panic("bimi: embedded roots.pem contains no certificates")
	}
	defaultRootsPool = pool
	defaultRootCount = count
}

// DefaultRoots returns a copy of the embedded BIMI Mark Verifying Authority
// (MVA) trust root pool. Callers may safely mutate the returned pool.
func DefaultRoots() *x509.CertPool {
	defaultRootsOnce.Do(loadDefaultRoots)
	return defaultRootsPool.Clone()
}

// DefaultRootCount returns the number of embedded BIMI MVA root certificates.
func DefaultRootCount() int {
	defaultRootsOnce.Do(loadDefaultRoots)
	return defaultRootCount
}
