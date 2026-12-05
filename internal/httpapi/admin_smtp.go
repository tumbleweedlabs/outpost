package httpapi

import (
	"context"
	"errors"
	"net/http"
	"sync"

	"github.com/danielgtaylor/huma/v2"
	"github.com/go-chi/chi/v5"

	"github.com/tumbleweedlabs/outpost/internal/crypto"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/logging"
	"github.com/tumbleweedlabs/outpost/internal/mailer"
	"github.com/tumbleweedlabs/outpost/internal/settings"
)

const smtpSettingsPath = "/api/v1/admin/settings/smtp"

type smtpSettingsInput struct {
	Body settings.SMTPSettingsPatch
}

type smtpSettingsOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         settings.SMTPSettingsView
}

// SMTPTestEmailResult reports the outcome of POST /api/v1/admin/settings/smtp/test,
// including the mail server's response on acceptance or refusal.
type SMTPTestEmailResult struct {
	OK             bool   `json:"ok" doc:"True when the SMTP server accepted the test email."`
	Recipient      string `json:"recipient" doc:"Signed-in Admin email address the test email was sent to."`
	ServerResponse string `json:"server_response,omitempty" doc:"Reply reported by the mail server, including any refusal code and text."`
	Error          string `json:"error,omitempty" doc:"Plain-English failure summary when ok is false."`
}

type smtpTestEmailOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         SMTPTestEmailResult
}

// registerAdminSMTP mounts Admin Outbound SMTP settings and test email routes.
//
// Mount read routes on adminAPI and mutating settings routes on adminStepUpAPI
// (Step-up Re-authentication required). Raw chi routes can use adminRoot (already
// wrapped with Admin auth middleware) with OpenAPI schemas documented on api.
func registerAdminSMTP(_ chi.Router, _, adminAPI, adminStepUpAPI huma.API, deps Dependencies) {
	var testInFlight sync.Map

	get := accountOperation("getSMTPSettings", http.MethodGet, smtpSettingsPath, "Get Outbound SMTP settings", adminTag)
	huma.Register(adminAPI, get, func(_ context.Context, _ *struct{}) (*smtpSettingsOutput, error) {
		return &smtpSettingsOutput{
			CacheControl: "no-store",
			Body:         settings.SMTPSettings(deps.Config()),
		}, nil
	})

	patch := accountOperation("patchSMTPSettings", http.MethodPatch, smtpSettingsPath, "Update Outbound SMTP settings", adminTag)
	patch.Errors = []int{http.StatusConflict, http.StatusUnprocessableEntity}
	huma.Register(adminStepUpAPI, patch, func(ctx context.Context, in *smtpSettingsInput) (*smtpSettingsOutput, error) {
		svc, p, err := settingsService(ctx, deps)
		if err != nil {
			return nil, err
		}
		view, err := svc.UpdateSMTPSettings(ctx, p, in.Body, ClientInfoFromContext(ctx).IP)
		if err != nil {
			return nil, mapSettingsError(ctx, deps.Logger, err)
		}
		return &smtpSettingsOutput{
			CacheControl: "no-store",
			Body:         view,
		}, nil
	})

	testOp := accountOperation("sendSMTPTestEmail", http.MethodPost, smtpSettingsPath+"/test", "Send a test email to the signed-in Admin", adminTag)
	testOp.Errors = []int{http.StatusUnprocessableEntity, http.StatusTooManyRequests, http.StatusServiceUnavailable}
	huma.Register(adminAPI, testOp, func(ctx context.Context, _ *struct{}) (*smtpTestEmailOutput, error) {
		svc, p, err := accountService(ctx, deps)
		if err != nil {
			return nil, err
		}
		if _, busy := testInFlight.LoadOrStore(p.UserID, struct{}{}); busy {
			return nil, NewProblem(http.StatusTooManyRequests, "smtp_test_busy", "Another test email is already being sent. Wait for it to finish.")
		}
		defer testInFlight.Delete(p.UserID)

		user, err := svc.GetUser(ctx, p.UserID)
		if err != nil {
			return nil, mapAuthError(ctx, deps.Logger, err)
		}

		var store *db.Store
		if deps.Store != nil {
			store = deps.Store()
		}
		var cryptoSvc *crypto.Service
		if deps.Crypto != nil {
			cryptoSvc = deps.Crypto()
		}
		sender := mailer.New(mailer.Options{
			Config:          deps.Config,
			Store:           store,
			Crypto:          cryptoSvc,
			Clock:           deps.Clock,
			Logger:          deps.Logger,
			ProviderNetwork: deps.ProviderNetwork,
		})
		if !sender.Configured() {
			return nil, NewProblem(http.StatusUnprocessableEntity, "smtp_not_configured", "Configure an SMTP host and From address before sending a test email.")
		}

		res, sendErr := sender.SendTestEmail(ctx, user.Email)
		if sendErr == nil {
			return &smtpTestEmailOutput{
				CacheControl: "no-store",
				Body: SMTPTestEmailResult{
					OK:             true,
					Recipient:      user.Email,
					ServerResponse: res.ServerResponse,
				},
			}, nil
		}

		result := SMTPTestEmailResult{
			OK:        false,
			Recipient: user.Email,
		}
		var rejected *mailer.RejectedError
		var authErr *mailer.AuthError
		switch {
		case errors.Is(sendErr, mailer.ErrNotConfigured):
			return nil, NewProblem(http.StatusUnprocessableEntity, "smtp_not_configured", "Configure an SMTP host and From address before sending a test email.")
		case errors.As(sendErr, &rejected):
			result.ServerResponse = rejected.ServerResponse()
			result.Error = rejected.Error()
		case errors.As(sendErr, &authErr):
			result.ServerResponse = authErr.ServerResponse()
			result.Error = authErr.Error()
		case errors.Is(sendErr, mailer.ErrDestinationBlocked),
			errors.Is(sendErr, mailer.ErrConnectionFailed),
			errors.Is(sendErr, mailer.ErrAuthFailed),
			errors.Is(sendErr, mailer.ErrInvalidConfig):
			result.Error = sendErr.Error()
		default:
			if deps.Logger != nil {
				logging.FromContext(ctx, deps.Logger).ErrorContext(ctx, "outbound SMTP test email failed unexpectedly", "error", sendErr)
			}
			result.Error = "Could not send the test email due to an internal error. Check the Outpost logs."
		}
		return &smtpTestEmailOutput{
			CacheControl: "no-store",
			Body:         result,
		}, nil
	})
}
