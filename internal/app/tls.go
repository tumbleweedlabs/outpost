package app

import (
	"context"
	"crypto/tls"
	"fmt"
	"log/slog"
	"os"
	"sync/atomic"
	"time"
)

const tlsReloadInterval = time.Second

type tlsFileTimes struct {
	cert time.Time
	key  time.Time
}

type tlsCertificate struct {
	certFile, keyFile string
	current           atomic.Pointer[tls.Certificate]
	times             tlsFileTimes
}

func loadTLSCertificate(certFile, keyFile string) (*tlsCertificate, error) {
	cert := &tlsCertificate{certFile: certFile, keyFile: keyFile}
	times, err := cert.fileTimes()
	if err != nil {
		return nil, err
	}
	if err := cert.load(times); err != nil {
		return nil, err
	}
	return cert, nil
}

func (c *tlsCertificate) fileTimes() (tlsFileTimes, error) {
	cert, err := os.Stat(c.certFile)
	if err != nil {
		return tlsFileTimes{}, err
	}
	key, err := os.Stat(c.keyFile)
	if err != nil {
		return tlsFileTimes{}, err
	}
	return tlsFileTimes{cert: cert.ModTime(), key: key.ModTime()}, nil
}

func (c *tlsCertificate) load(times tlsFileTimes) error {
	pair, err := tls.LoadX509KeyPair(c.certFile, c.keyFile)
	if err != nil {
		return fmt.Errorf("load TLS certificate and key: %w", err)
	}
	c.current.Store(&pair)
	c.times = times
	return nil
}

func (c *tlsCertificate) getCertificate(*tls.ClientHelloInfo) (*tls.Certificate, error) {
	return c.current.Load(), nil
}

// watch serializes signal-based and file-based reloads. Handshakes keep using
// the last valid pair while operators replace files or correct a broken pair.
func (c *tlsCertificate) watch(ctx context.Context, signals <-chan os.Signal, logger *slog.Logger) {
	ticker := time.NewTicker(tlsReloadInterval)
	defer ticker.Stop()

	pending := false
	var lastError string
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		case _, ok := <-signals:
			if !ok {
				signals = nil
				continue
			}
			pending = true
		}

		times, err := c.fileTimes()
		if err == nil && (pending || times != c.times) {
			err = c.load(times)
			if err == nil {
				pending = false
				logger.Info("reloaded direct TLS certificate")
			}
		}
		if err != nil {
			pending = true
			if lastError != err.Error() {
				logger.Warn("direct TLS certificate reload failed; keeping the previous certificate", "error", err)
			}
			lastError = err.Error()
		} else {
			lastError = ""
		}
	}
}
