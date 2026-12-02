package mail_test

import (
	"bufio"
	"context"
	"errors"
	"io"
	"net"
	"net/netip"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/mail"
	"github.com/tumbleweedlabs/outpost/internal/outbound"
)

func TestServiceLifecycleAndOutboundHelpers(t *testing.T) {
	t.Parallel()

	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = ln.Close() })
	go func() {
		for {
			conn, err := ln.Accept()
			if err != nil {
				return
			}
			go func(c net.Conn) {
				defer c.Close()
				_, _ = io.WriteString(c, "* OK mail ready\r\n")
			}(conn)
		}
	}()

	svc, err := mail.NewService(mail.Options{
		ProviderNetwork: outbound.Network{
			LookupIP: func(_ context.Context, _, host string) ([]netip.Addr, error) {
				if host == "imap.example.test." {
					return []netip.Addr{netip.MustParseAddr("93.184.216.34")}, nil
				}
				return nil, errors.New("unknown host")
			},
			Dial: func(ctx context.Context, network, _ string) (net.Conn, error) {
				return (&net.Dialer{}).DialContext(ctx, network, ln.Addr().String())
			},
		},
	})
	if err != nil {
		t.Fatalf("NewService: %v", err)
	}
	if err := svc.Start(t.Context()); err != nil {
		t.Fatalf("Start: %v", err)
	}

	conn, err := svc.DialContext(t.Context(), "tcp", "imap.example.test:143")
	if err != nil {
		t.Fatalf("DialContext: %v", err)
	}
	line, err := bufio.NewReader(conn).ReadString('\n')
	_ = conn.Close()
	if err != nil || line != "* OK mail ready\r\n" {
		t.Fatalf("read = %q, %v; want * OK mail ready", line, err)
	}

	if err := svc.Close(); err != nil {
		t.Fatalf("Close: %v", err)
	}
	// Close is idempotent.
	if err := svc.Close(); err != nil {
		t.Fatalf("second Close: %v", err)
	}
}
