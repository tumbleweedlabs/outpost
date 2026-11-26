package auth

import (
	"context"
	"crypto/subtle"
	"errors"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/coreos/go-oidc/v3/oidc"
	"golang.org/x/oauth2"

	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
)

var (
	ErrOIDCDisabled   = errors.New("OIDC sign-in is unavailable")
	ErrOIDCProvider   = errors.New("OIDC provider could not be reached or is misconfigured")
	ErrOIDCFlow       = errors.New("invalid, expired, or already-used OIDC request")
	ErrOIDCIdentity   = errors.New("OIDC provider returned an invalid identity")
	ErrOIDCUnlinked   = errors.New("OIDC identity is not linked to an Outpost account")
	ErrOIDCDisallowed = errors.New("OIDC identity does not meet the Instance access policy")
	ErrOIDCConflict   = errors.New("OIDC identity or account already has a binding for this issuer")
	ErrOIDCUnlinkLast = errors.New("unlinking would remove the User's only enabled login method")
)

type oidcProvider struct {
	*oidc.Provider
	endSessionEndpoint string
}

func oidcHTTPClient(source *http.Client) *http.Client {
	if source == nil {
		source = &http.Client{Timeout: 10 * time.Second}
	}
	client := *source
	// Discovery documents and credentials are fetched only at validated HTTPS
	// endpoints. Never forward an authorization code, PKCE verifier or secret
	// through a redirect supplied by a provider.
	client.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	return &client
}

func (s *Service) discoverOIDC(ctx context.Context, issuer string) (*oidcProvider, error) {
	if !validOIDCEndpoint(issuer) {
		return nil, ErrOIDCProvider
	}
	ctx = oidc.ClientContext(ctx, s.oidcHTTPClient)
	provider, err := oidc.NewProvider(ctx, issuer)
	if err != nil {
		return nil, ErrOIDCProvider
	}
	var metadata struct {
		JWKS       string `json:"jwks_uri"`
		EndSession string `json:"end_session_endpoint"`
	}
	if err := provider.Claims(&metadata); err != nil {
		return nil, ErrOIDCProvider
	}
	endpoints := provider.Endpoint()
	for _, endpoint := range []string{endpoints.AuthURL, endpoints.TokenURL, metadata.JWKS} {
		if !validOIDCEndpoint(endpoint) {
			return nil, ErrOIDCProvider
		}
	}
	for _, endpoint := range []string{provider.UserInfoEndpoint(), metadata.EndSession} {
		if endpoint != "" && !validOIDCEndpoint(endpoint) {
			return nil, ErrOIDCProvider
		}
	}
	return &oidcProvider{Provider: provider, endSessionEndpoint: metadata.EndSession}, nil
}

func validOIDCEndpoint(raw string) bool {
	if strings.ContainsAny(raw, "#\\") {
		return false
	}
	u, err := url.Parse(raw)
	return err == nil && u.Scheme == "https" && u.Hostname() != "" && u.User == nil
}

func (p *oidcProvider) client(cfg *config.Config, secret string) oauth2.Config {
	scopes := []string{oidc.ScopeOpenID, "profile", "email"}
	if len(cfg.OIDC.AllowedGroups) > 0 || cfg.OIDC.SyncAdminGroups {
		scopes = append(scopes, "groups")
	}
	return oauth2.Config{ClientID: cfg.OIDC.ClientID, ClientSecret: secret, Endpoint: p.Endpoint(),
		RedirectURL: cfg.PublicURL + OIDCCallbackPath, Scopes: scopes}
}

type oidcClaims struct {
	Email           string   `json:"email"`
	EmailVerified   *bool    `json:"email_verified"`
	Name            string   `json:"name"`
	Groups          []string `json:"groups"`
	AuthTime        int64    `json:"auth_time"`
	AuthorizedParty string   `json:"azp"`
}

func (s *Service) exchangeOIDC(ctx context.Context, provider *oidcProvider, cfg *config.Config, code string, flow sqlcgen.OidcFlow) (*oidc.IDToken, oidcClaims, string, error) {
	var claims oidcClaims
	secret, err := s.oidcClientSecret(ctx, cfg)
	if err != nil {
		return nil, claims, "", ErrOIDCProvider
	}
	client := provider.client(cfg, secret)
	ctx = oidc.ClientContext(ctx, s.oidcHTTPClient)
	token, err := client.Exchange(ctx, code, oauth2.VerifierOption(flow.Verifier))
	if err != nil {
		return nil, claims, "", ErrOIDCIdentity
	}
	raw, _ := token.Extra("id_token").(string)
	verified, err := provider.VerifierContext(ctx, &oidc.Config{
		ClientID: cfg.OIDC.ClientID, Now: s.clock.Now,
	}).Verify(ctx, raw)
	if err != nil || verified.Issuer != cfg.OIDC.Issuer || verified.Subject == "" || len(verified.Subject) > 255 ||
		verified.IssuedAt.IsZero() || verified.IssuedAt.After(s.clock.Now().Add(30*time.Second)) ||
		subtle.ConstantTimeCompare([]byte(verified.Nonce), []byte(flow.Nonce)) != 1 {
		return nil, claims, "", ErrOIDCIdentity
	}
	if err := verified.Claims(&claims); err != nil ||
		((len(verified.Audience) > 1 || claims.AuthorizedParty != "") && claims.AuthorizedParty != cfg.OIDC.ClientID) {
		return nil, claims, "", ErrOIDCIdentity
	}
	if verified.AccessTokenHash != "" && verified.VerifyAccessToken(token.AccessToken) != nil {
		return nil, claims, "", ErrOIDCIdentity
	}
	needsEmail := (cfg.OIDC.AutoLinkEmail || cfg.OIDC.JITProvisioning) && (claims.Email == "" || claims.EmailVerified == nil)
	needsGroups := (len(cfg.OIDC.AllowedGroups) > 0 || cfg.OIDC.SyncAdminGroups) && claims.Groups == nil
	if provider.UserInfoEndpoint() != "" && (needsEmail || needsGroups) {
		info, err := provider.UserInfo(ctx, oauth2.StaticTokenSource(token))
		if err != nil || info.Subject != verified.Subject {
			return nil, claims, "", ErrOIDCIdentity
		}
		var additional oidcClaims
		if err := info.Claims(&additional); err != nil {
			return nil, claims, "", ErrOIDCIdentity
		}
		if needsEmail {
			claims.Email, claims.EmailVerified = additional.Email, additional.EmailVerified
		}
		if needsGroups {
			claims.Groups = additional.Groups
		}
		if claims.Name == "" {
			claims.Name = additional.Name
		}
	}
	return verified, claims, raw, nil
}
