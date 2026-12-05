package provideroauth

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"strings"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/httpx"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/outbound"
)

// Application is a configured external OAuth application. It never exposes its
// decrypted client secret.
type Application struct {
	ID               string
	Provider         string
	Name             string
	AuthorizationURL string
	TokenURL         string
	ClientID         string
	ClientSecretSet  bool
	Scopes           string
	ServerURL        string
	RedirectURI      string
	ETag             string
	Revision         int64
}

// ApplicationInput carries the Admin-supplied fields for creating or replacing
// an external OAuth application.
type ApplicationInput struct {
	Provider         string
	Name             string
	AuthorizationURL string
	TokenURL         string
	ClientID         string
	// ClientSecret is nil to keep the stored secret on update, "" to remove it,
	// or a non-empty string to encrypt and store it.
	ClientSecret *string
	Scopes       string
	ServerURL    string
}

// ApplicationETag returns the canonical quoted ETag for an OAuth application
// row, matching Outpost's conditional-request convention.
func ApplicationETag(appID string, revision int64) string {
	return fmt.Sprintf("%q", fmt.Sprintf("%s-%d", appID, revision))
}

func (s *Service) toApplication(row sqlcgen.SyncOauthApplication) Application {
	return Application{
		ID:               row.ID,
		Provider:         row.Provider,
		Name:             row.Name,
		AuthorizationURL: row.AuthorizationUrl,
		TokenURL:         row.TokenUrl,
		ClientID:         row.ClientID,
		ClientSecretSet:  row.ClientSecretCipher != "",
		Scopes:           row.Scopes,
		ServerURL:        row.ServerUrl,
		RedirectURI:      s.RedirectURI(),
		ETag:             ApplicationETag(row.ID, row.Revision),
		Revision:         row.Revision,
	}
}

func validateApplicationInput(in ApplicationInput) (ApplicationInput, error) {
	if !ValidProvider(in.Provider) {
		return in, httpx.NewProblem(http.StatusUnprocessableEntity, "invalid_provider", "Choose Google, Microsoft 365, Fastmail, or another CalDAV server.")
	}
	in.Name = strings.TrimSpace(in.Name)
	in.ClientID = strings.TrimSpace(in.ClientID)
	in.Scopes = strings.Join(strings.Fields(in.Scopes), " ")
	if in.Name == "" || in.ClientID == "" {
		return in, httpx.NewProblem(http.StatusUnprocessableEntity, "invalid_oauth_application", "Enter a name and client ID.")
	}
	// The browser visits the authorization URL; the Instance calls the token URL.
	authorize, err := url.Parse(strings.TrimSpace(in.AuthorizationURL))
	if err != nil || authorize.Scheme != "https" || authorize.Host == "" || authorize.User != nil || authorize.Fragment != "" {
		return in, httpx.NewProblem(http.StatusUnprocessableEntity, "invalid_oauth_application", "Enter an HTTPS authorization URL.")
	}
	in.AuthorizationURL = authorize.String()
	// Plain HTTP stays available for DAV servers on an approved private origin.
	token, err := outbound.URL(strings.TrimSpace(in.TokenURL))
	if err != nil {
		return in, httpx.NewProblem(http.StatusUnprocessableEntity, "invalid_oauth_application", "Enter a token URL that the Instance outbound policy allows.")
	}
	in.TokenURL = token.String()
	switch {
	case in.Provider == ProviderGoogle:
		if strings.TrimSpace(in.ServerURL) == "" {
			in.ServerURL = ""
			break
		}
		server, err := validateGoogleServerURL(in.ServerURL)
		if err != nil {
			return in, err
		}
		in.ServerURL = server.String()
	case in.Provider == ProviderGeneric || strings.TrimSpace(in.ServerURL) != "":
		server, err := outbound.URL(strings.TrimSpace(in.ServerURL))
		if err != nil {
			return in, httpx.NewProblem(http.StatusUnprocessableEntity, "invalid_server_url", err.Error())
		}
		in.ServerURL = server.String()
	}
	if in.Provider != ProviderGeneric && in.Provider != ProviderGoogle {
		in.ServerURL = ""
	}
	return in, nil
}

func validateGoogleServerURL(raw string) (*url.URL, error) {
	server, err := outbound.URL(strings.TrimSpace(raw))
	if err != nil {
		return nil, httpx.NewProblem(http.StatusUnprocessableEntity, "invalid_server_url", err.Error())
	}
	if server.RawQuery != "" || server.Fragment != "" {
		return nil, httpx.NewProblem(http.StatusUnprocessableEntity, "invalid_server_url", "Enter the API address without a query.")
	}
	if !strings.HasSuffix(server.Path, "/") {
		server.Path += "/"
		server.RawPath = ""
	}
	return server, nil
}

func (s *Service) sealClientSecret(ctx context.Context, appID string, secret *string, current string) (string, error) {
	if secret == nil {
		return current, nil
	}
	if *secret == "" {
		return "", nil
	}
	return s.crypto.EncryptForInstance(ctx, appID, ClientSecretPurpose, []byte(*secret))
}

// ListApplications returns all configured external OAuth applications ordered
// by name and ID.
func (s *Service) ListApplications(ctx context.Context) ([]Application, error) {
	rows, err := s.store.Queries().ListSyncOAuthApplications(ctx)
	if err != nil {
		return nil, err
	}
	out := make([]Application, 0, len(rows))
	for _, row := range rows {
		out = append(out, s.toApplication(row))
	}
	return out, nil
}

// ListApplicationsForPurpose returns only the OAuth applications whose
// provider is eligible for purpose.
func (s *Service) ListApplicationsForPurpose(ctx context.Context, purpose Purpose) ([]Application, error) {
	rows, err := s.store.Queries().ListSyncOAuthApplications(ctx)
	if err != nil {
		return nil, err
	}
	out := make([]Application, 0, len(rows))
	for _, row := range rows {
		if !EligibleForPurpose(purpose, row.Provider) {
			continue
		}
		out = append(out, s.toApplication(row))
	}
	return out, nil
}

// GetApplication returns one OAuth application by ID, or ErrApplicationNotFound.
func (s *Service) GetApplication(ctx context.Context, appID string) (Application, error) {
	row, err := s.store.Queries().GetSyncOAuthApplication(ctx, appID)
	if errors.Is(err, sql.ErrNoRows) {
		return Application{}, ErrApplicationNotFound
	}
	if err != nil {
		return Application{}, err
	}
	return s.toApplication(row), nil
}

// GetApplicationTx returns one OAuth application by ID using an existing
// transaction's Queries handle.
func (s *Service) GetApplicationTx(ctx context.Context, q *sqlcgen.Queries, appID string) (Application, error) {
	if q == nil {
		q = s.store.Queries()
	}
	row, err := q.GetSyncOAuthApplication(ctx, appID)
	if errors.Is(err, sql.ErrNoRows) {
		return Application{}, ErrApplicationNotFound
	}
	if err != nil {
		return Application{}, err
	}
	return s.toApplication(row), nil
}

// CreateApplication validates and inserts a new external OAuth application,
// verifying Admin and Step-up Re-authentication inside the write transaction.
func (s *Service) CreateApplication(ctx context.Context, p *authctx.Principal, in ApplicationInput) (Application, error) {
	body, err := validateApplicationInput(in)
	if err != nil {
		return Application{}, err
	}
	appID, err := id.New(id.PrefixOAuthApp)
	if err != nil {
		return Application{}, err
	}
	cipher, err := s.sealClientSecret(ctx, appID, body.ClientSecret, "")
	if err != nil {
		return Application{}, err
	}
	var out Application
	err = s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := s.authorizeMutation(ctx, q, p, true, true); err != nil {
			return err
		}
		row, err := q.CreateSyncOAuthApplication(ctx, sqlcgen.CreateSyncOAuthApplicationParams{
			ID:                 appID,
			Provider:           body.Provider,
			Name:               body.Name,
			AuthorizationUrl:   body.AuthorizationURL,
			TokenUrl:           body.TokenURL,
			ClientID:           body.ClientID,
			ClientSecretCipher: cipher,
			Scopes:             body.Scopes,
			ServerUrl:          body.ServerURL,
		})
		if err != nil {
			return err
		}
		out = s.toApplication(row)
		return nil
	})
	return out, err
}

// UpdateApplication replaces an existing external OAuth application after
// verifying Admin + Step-up Re-authentication, ETag match, and immutable
// provider inside the write transaction.
func (s *Service) UpdateApplication(ctx context.Context, p *authctx.Principal, appID, ifMatch string, in ApplicationInput) (Application, error) {
	body, err := validateApplicationInput(in)
	if err != nil {
		return Application{}, err
	}
	cipher := ""
	if body.ClientSecret != nil {
		cipher, err = s.sealClientSecret(ctx, appID, body.ClientSecret, "")
		if err != nil {
			return Application{}, err
		}
	}
	var out Application
	err = s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := s.authorizeMutation(ctx, q, p, true, true); err != nil {
			return err
		}
		current, err := q.GetSyncOAuthApplication(ctx, appID)
		if errors.Is(err, sql.ErrNoRows) {
			return ErrApplicationNotFound
		}
		if err != nil {
			return err
		}
		if err := matchETag(ifMatch, ApplicationETag(current.ID, current.Revision)); err != nil {
			return err
		}
		if current.Provider != body.Provider {
			return httpx.NewProblem(http.StatusUnprocessableEntity, "invalid_provider", "An OAuth application cannot change provider.")
		}
		if body.ClientSecret == nil {
			cipher = current.ClientSecretCipher
		}
		row, err := q.UpdateSyncOAuthApplication(ctx, sqlcgen.UpdateSyncOAuthApplicationParams{
			ID:                 current.ID,
			Name:               body.Name,
			AuthorizationUrl:   body.AuthorizationURL,
			TokenUrl:           body.TokenURL,
			ClientID:           body.ClientID,
			ClientSecretCipher: cipher,
			Scopes:             body.Scopes,
			ServerUrl:          body.ServerURL,
		})
		if err != nil {
			return err
		}
		out = s.toApplication(row)
		return nil
	})
	return out, err
}

// DeleteApplication removes an external OAuth application after verifying
// Admin and Step-up Re-authentication inside the write transaction.
func (s *Service) DeleteApplication(ctx context.Context, p *authctx.Principal, appID string) error {
	return s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := s.authorizeMutation(ctx, q, p, true, true); err != nil {
			return err
		}
		if _, err := q.GetSyncOAuthApplication(ctx, appID); errors.Is(err, sql.ErrNoRows) {
			return ErrApplicationNotFound
		} else if err != nil {
			return err
		}
		return q.DeleteSyncOAuthApplication(ctx, appID)
	})
}

func matchETag(ifMatch, current string) error {
	if ifMatch == "" {
		return httpx.NewProblem(http.StatusPreconditionRequired, "precondition_required", "Supply the current ETag in If-Match.")
	}
	if ifMatch != current {
		return httpx.NewProblem(http.StatusPreconditionFailed, "precondition_failed", "This item changed. Reload it and try again.")
	}
	return nil
}
