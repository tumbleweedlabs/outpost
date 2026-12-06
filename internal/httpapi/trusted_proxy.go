package httpapi

import (
	"context"
	"net/http"
	"net/netip"

	"github.com/tumbleweedlabs/outpost/internal/httpx"
)

// ClientInfo is aliased from httpx so existing callers keep compiling unchanged.
type ClientInfo = httpx.ClientInfo

// ClientInfoFromContext returns the resolved ClientInfo for the request.
func ClientInfoFromContext(ctx context.Context) ClientInfo {
	return httpx.ClientInfoFromContext(ctx)
}

// TrustedProxyMiddleware enforces fail-closed trusted_proxies handling.
func TrustedProxyMiddleware(getPrefixes func() []netip.Prefix) func(http.Handler) http.Handler {
	return httpx.TrustedProxyMiddleware(getPrefixes)
}
