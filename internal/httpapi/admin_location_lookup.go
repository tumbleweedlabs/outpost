package httpapi

import (
	"context"
	"net/http"
	"sync"

	"github.com/danielgtaylor/huma/v2"

	"github.com/tumbleweedlabs/outpost/internal/settings"
)

const adminLocationLookupPath = "/api/v1/admin/settings/location-lookup"

type adminLocationLookupOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         settings.LocationLookupSettingsView
}

type patchAdminLocationLookupInput struct {
	Body settings.LocationLookupPatch
}

type testAdminLocationLookupInput struct {
	Body settings.LocationLookupTestRequest
}

type testAdminLocationLookupOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         settings.LocationLookupTestResult
}

// registerAdminLocationLookup mounts Admin Privacy outside location lookup
// settings and "Test lookup" probe routes. Read routes sit on adminAPI;
// mutating and probe routes sit on adminStepUpAPI (Step-up Re-authentication
// required).
func registerAdminLocationLookup(adminAPI, adminStepUpAPI huma.API, deps Dependencies) {
	var testInFlight sync.Map

	getOp := accountOperation("getAdminLocationLookupSettings", http.MethodGet, adminLocationLookupPath, "Get outside location lookup settings and config locks", adminTag)
	huma.Register(adminAPI, getOp, func(ctx context.Context, _ *struct{}) (*adminLocationLookupOutput, error) {
		svc, _, err := settingsService(ctx, deps)
		if err != nil {
			return nil, err
		}
		return &adminLocationLookupOutput{
			CacheControl: "no-store",
			Body:         svc.GetLocationLookupSettings(),
		}, nil
	})

	patchOp := accountOperation("patchAdminLocationLookupSettings", http.MethodPatch, adminLocationLookupPath, "Update outside location lookup settings", adminTag)
	patchOp.Errors = []int{http.StatusConflict, http.StatusUnprocessableEntity}
	huma.Register(adminStepUpAPI, patchOp, func(ctx context.Context, in *patchAdminLocationLookupInput) (*adminLocationLookupOutput, error) {
		svc, p, err := settingsService(ctx, deps)
		if err != nil {
			return nil, err
		}
		res, err := svc.UpdateLocationLookupSettings(ctx, p, in.Body, ClientInfoFromContext(ctx).IP)
		if err != nil {
			return nil, mapSettingsError(ctx, deps.Logger, err)
		}
		return &adminLocationLookupOutput{
			CacheControl: "no-store",
			Body:         res,
		}, nil
	})

	testOp := accountOperation("testAdminLocationLookupSettings", http.MethodPost, adminLocationLookupPath+"/test", "Test outside location lookup provider connectivity", adminTag)
	testOp.Errors = []int{http.StatusUnprocessableEntity, http.StatusTooManyRequests, http.StatusServiceUnavailable}
	huma.Register(adminStepUpAPI, testOp, func(ctx context.Context, in *testAdminLocationLookupInput) (*testAdminLocationLookupOutput, error) {
		svc, p, err := settingsService(ctx, deps)
		if err != nil {
			return nil, err
		}
		if _, busy := testInFlight.LoadOrStore(p.UserID, struct{}{}); busy {
			return nil, NewProblem(http.StatusTooManyRequests, "location_lookup_test_busy", "Another location lookup test is already running. Wait for it to finish.")
		}
		defer testInFlight.Delete(p.UserID)

		res, err := svc.TestLocationLookup(ctx, p, in.Body, ClientInfoFromContext(ctx).IP)
		if err != nil {
			return nil, mapSettingsError(ctx, deps.Logger, err)
		}
		return &testAdminLocationLookupOutput{
			CacheControl: "no-store",
			Body:         res,
		}, nil
	})
}
