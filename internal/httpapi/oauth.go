package httpapi

import (
	"context"
	"errors"
	"mime"
	"net/http"
	"net/url"

	"github.com/go-chi/chi/v5"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/authctx"
)

func registerOAuthRoutes(root chi.Router, deps Dependencies) {
	root.Get(auth.OAuthAuthorizePath, func(w http.ResponseWriter, r *http.Request) {
		oauthNoStore(w)
		svc := routeAuthService(deps)
		if svc == nil {
			writeOAuthError(w, http.StatusServiceUnavailable, "temporarily_unavailable")
			return
		}
		query, err := url.ParseQuery(r.URL.RawQuery)
		if len(r.URL.RawQuery) > 4096 || err != nil || !singleFormValues(query) {
			writeOAuthError(w, http.StatusBadRequest, "invalid_request")
			return
		}
		clientID, redirect := query.Get("client_id"), query.Get("redirect_uri")
		if err := svc.CheckOAuthRedirect(r.Context(), clientID, redirect); err != nil {
			status, code := oauthError(err)
			writeOAuthError(w, status, code)
			return
		}
		state := query.Get("state")
		if query.Get("response_type") != "code" {
			oauthRedirect(w, r, redirect, state, "error", "unsupported_response_type")
			return
		}
		challenge := query.Get("code_challenge")
		if query.Get("code_challenge_method") != "S256" || !auth.ValidOAuthChallenge(challenge) {
			oauthRedirect(w, r, redirect, state, "error", "invalid_request")
			return
		}
		scopes, err := auth.NormalizeOAuthScopes(query.Get("scope"))
		if err != nil {
			oauthRedirect(w, r, redirect, state, "error", "invalid_scope")
			return
		}

		p, err := svc.AuthenticateSession(r.Context(), r)
		if err != nil {
			next := auth.OAuthAuthorizePath + "?" + query.Encode()
			http.Redirect(w, r, "/login?"+url.Values{"next": {next}}.Encode(), http.StatusFound)
			return
		}
		code, err := svc.IssueOAuthCode(r.Context(), p, auth.OAuthAuthorization{
			ClientID: clientID, RedirectURI: redirect, Challenge: challenge, Scopes: scopes,
		})
		if errors.Is(err, auth.ErrAdminRequired) || errors.Is(err, authctx.ErrUnauthenticated) {
			oauthRedirect(w, r, redirect, state, "error", "access_denied")
			return
		}
		if err != nil {
			oauthRedirect(w, r, redirect, state, "error", "server_error")
			return
		}
		oauthRedirect(w, r, redirect, state, "code", code)
	})

	root.Post(auth.OAuthTokenPath, oauthFormHandler(deps, func(ctx context.Context, svc *auth.Service, form url.Values) (any, error) {
		clientID := form.Get("client_id")
		switch form.Get("grant_type") {
		case "authorization_code":
			if form.Get("code") == "" || form.Get("redirect_uri") == "" || form.Get("code_verifier") == "" {
				return nil, oauthRequestError("invalid_request")
			}
			return svc.ExchangeOAuthCode(ctx, clientID, form.Get("redirect_uri"), form.Get("code"), form.Get("code_verifier"))
		case "refresh_token":
			if form.Get("refresh_token") == "" {
				return nil, oauthRequestError("invalid_request")
			}
			return svc.RefreshOAuth(ctx, clientID, form.Get("refresh_token"), form.Get("scope"))
		case "":
			return nil, oauthRequestError("invalid_request")
		default:
			return nil, oauthRequestError("unsupported_grant_type")
		}
	}))

	root.Post(auth.OAuthRevokePath, oauthFormHandler(deps, func(ctx context.Context, svc *auth.Service, form url.Values) (any, error) {
		if form.Get("token") == "" {
			return nil, oauthRequestError("invalid_request")
		}
		return nil, svc.RevokeOAuthToken(ctx, form.Get("client_id"), form.Get("token"))
	}))
}

func routeAuthService(deps Dependencies) *auth.Service {
	if deps.Auth == nil {
		return nil
	}
	return deps.Auth()
}

type oauthRequestError string

func (e oauthRequestError) Error() string { return string(e) }

func oauthFormHandler(deps Dependencies, handle func(context.Context, *auth.Service, url.Values) (any, error)) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		oauthNoStore(w)
		svc := routeAuthService(deps)
		if svc == nil {
			writeOAuthError(w, http.StatusServiceUnavailable, "temporarily_unavailable")
			return
		}
		r.Body = http.MaxBytesReader(w, r.Body, 8<<10)
		mediaType, _, _ := mime.ParseMediaType(r.Header.Get("Content-Type"))
		if mediaType != "application/x-www-form-urlencoded" || r.ParseForm() != nil || !singleFormValues(r.PostForm) {
			writeOAuthError(w, http.StatusBadRequest, "invalid_request")
			return
		}
		if r.Header.Get("Authorization") != "" || r.PostForm.Has("client_secret") || !svc.OAuthClientRegistered(r.Context(), r.PostForm.Get("client_id")) {
			writeOAuthError(w, http.StatusBadRequest, "invalid_client")
			return
		}
		body, err := handle(r.Context(), svc, r.PostForm)
		if err != nil {
			status, code := oauthError(err)
			writeOAuthError(w, status, code)
			return
		}
		if body == nil {
			w.WriteHeader(http.StatusOK)
			return
		}
		writeJSON(w, http.StatusOK, body)
	}
}

func singleFormValues(values url.Values) bool {
	for _, list := range values {
		if len(list) != 1 {
			return false
		}
	}
	return true
}

func oauthError(err error) (int, string) {
	var requestErr oauthRequestError
	switch {
	case errors.As(err, &requestErr):
		return http.StatusBadRequest, requestErr.Error()
	case errors.Is(err, auth.ErrOAuthClient):
		return http.StatusBadRequest, "invalid_client"
	case errors.Is(err, auth.ErrOAuthRedirect):
		return http.StatusBadRequest, "invalid_request"
	case errors.Is(err, auth.ErrOAuthScope):
		return http.StatusBadRequest, "invalid_scope"
	case errors.Is(err, auth.ErrOAuthGrant):
		return http.StatusBadRequest, "invalid_grant"
	default:
		return http.StatusInternalServerError, "server_error"
	}
}

func oauthNoStore(w http.ResponseWriter) {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Pragma", "no-cache")
	w.Header().Set("Referrer-Policy", "no-referrer")
}

func writeOAuthError(w http.ResponseWriter, status int, code string) {
	writeJSON(w, status, map[string]string{"error": code})
}

func oauthRedirect(w http.ResponseWriter, r *http.Request, redirect, state, key, value string) {
	query := url.Values{key: {value}}
	if state != "" {
		query.Set("state", state)
	}
	// Registered callback URIs have no existing query or fragment.
	http.Redirect(w, r, redirect+"?"+query.Encode(), http.StatusFound)
}
