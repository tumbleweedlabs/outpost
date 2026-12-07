package provideroauth

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"net/http"
	"time"

	"golang.org/x/oauth2"

	"github.com/tumbleweedlabs/outpost/internal/outbound"
)

// RefreshRequest supplies the purpose, application, and current token for a
// provider token refresh.
type RefreshRequest struct {
	Purpose       Purpose
	ApplicationID string
	Token         Token
	// Policy optionally supplies an already-loaded outbound policy. When nil,
	// Service loads the Instance's current outbound policy from SQLite.
	Policy *outbound.Policy
}

// LockRefresh acquires a per-key exclusive refresh lock so concurrent callers
// refreshing the same credential (such as multiple IMAP/SMTP connections for
// one Mail Account or concurrent sync operations for one Sync Connection)
// serialize their upstream token requests. Returns ctx.Err() if ctx is
// canceled before the lock is acquired.
func (s *Service) LockRefresh(ctx context.Context, key string) (func(), error) {
	v, _ := s.refreshLocks.LoadOrStore(key, make(chan struct{}, 1))
	ch := v.(chan struct{})
	select {
	case ch <- struct{}{}:
		return func() { <-ch }, nil
	case <-ctx.Done():
		return nil, ctx.Err()
	}
}

// WithRefreshLock runs fn while holding the per-key refresh lock.
func (s *Service) WithRefreshLock(ctx context.Context, key string, fn func() error) error {
	unlock, err := s.LockRefresh(ctx, key)
	if err != nil {
		return err
	}
	defer unlock()
	return fn()
}

// RefreshToken exchanges a refresh token for a fresh Token through the
// Instance's SSRF-safe outbound policy using AuthStyleInParams. It preserves
// form-encoded expires_in parsing, keeps the prior refresh token and scope
// when omitted by the provider, and classifies permanent grant revocations
// separately from transient endpoint errors.
//
// RefreshToken does NOT acquire LockRefresh; callers (Mail Accounts and Sync
// Connections) acquire LockRefresh or WithRefreshLock around their
// reload-refresh-save critical section.
func (s *Service) RefreshToken(ctx context.Context, req RefreshRequest) (Token, error) {
	if req.Token.RefreshToken == "" || req.ApplicationID == "" {
		return Token{}, ErrGrantRevoked
	}
	appRow, err := s.store.Queries().GetSyncOAuthApplication(ctx, req.ApplicationID)
	if errors.Is(err, sql.ErrNoRows) {
		return Token{}, fmt.Errorf("%w: %w", ErrGrantRevoked, ErrApplicationNotFound)
	}
	if err != nil {
		return Token{}, err
	}
	cfg, err := s.oauthConfig(ctx, req.Purpose, appRow, nil)
	if err != nil {
		return Token{}, err
	}
	refreshCtx, cancel := context.WithTimeout(ctx, s.tokenTimeout)
	defer cancel()

	var policy outbound.Policy
	if req.Policy != nil {
		policy = *req.Policy
	} else {
		policy, err = s.OutboundPolicy(refreshCtx)
		if err != nil {
			return Token{}, err
		}
	}
	httpCtx := context.WithValue(refreshCtx, oauth2.HTTPClient, policy.Client())
	expired := &oauth2.Token{
		AccessToken:  req.Token.AccessToken,
		RefreshToken: req.Token.RefreshToken,
		TokenType:    req.Token.TokenType,
		Expiry:       time.Unix(1, 0),
	}
	fresh, err := cfg.TokenSource(httpCtx, expired).Token()
	if err != nil {
		var retrieve *oauth2.RetrieveError
		if errors.As(err, &retrieve) && retrieve.ErrorCode == "invalid_grant" && grantRefusal(retrieve) {
			return Token{}, ErrGrantRevoked
		}
		// Never include the provider response body in errors or logs, as it may
		// echo secrets.
		return Token{}, ErrTokenRefreshFailed
	}
	if fresh.AccessToken == "" {
		return Token{}, fmt.Errorf("%w: %w", ErrTokenRefreshFailed, ErrEmptyAccessToken)
	}
	renewed := TokenFromOAuth2(fresh, nil, s.clock.Now())
	if renewed.RefreshToken == "" {
		renewed.RefreshToken = req.Token.RefreshToken
	}
	if _, reported := fresh.Extra("scope").(string); !reported {
		renewed.Scope = req.Token.Scope
	}
	return renewed, nil
}

// grantRefusal reports whether a token endpoint's invalid_grant answer means
// the grant is permanently revoked. A 429 rate limit or 5xx server error that
// happens to carry the error code is temporary.
func grantRefusal(retrieve *oauth2.RetrieveError) bool {
	if retrieve.Response == nil {
		return true
	}
	code := retrieve.Response.StatusCode
	return code >= 400 && code < 500 && code != http.StatusTooManyRequests
}
