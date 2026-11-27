package httpapi

import (
	"context"
	"net/http"

	"github.com/danielgtaylor/huma/v2"

	"github.com/tumbleweedlabs/outpost/internal/drive"
)

type driveWatchOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         drive.WatchStatus
}

func registerDriveWatch(api huma.API, deps Dependencies) {
	status := accountOperation("getDriveWatchStatus", http.MethodGet, "/api/v1/drive/watch", "Get local Drive watch status", "Drive")
	status.Errors = append(status.Errors, http.StatusServiceUnavailable)
	huma.Register(api, status, driveWatchHandler(deps, (*drive.Service).WatchStatus))

	rescan := accountOperation("rescanDrive", http.MethodPost, "/api/v1/drive/rescan", "Queue a scan of the authenticated Workspace's Drive", "Drive")
	rescan.DefaultStatus = http.StatusAccepted
	rescan.Errors = append(rescan.Errors, http.StatusServiceUnavailable)
	huma.Register(api, rescan, driveWatchHandler(deps, (*drive.Service).Rescan))
}

func driveWatchHandler(deps Dependencies, action func(*drive.Service, context.Context, string) (drive.WatchStatus, error)) func(context.Context, *struct{}) (*driveWatchOutput, error) {
	return func(ctx context.Context, _ *struct{}) (*driveWatchOutput, error) {
		svc, principal, err := driveRequest(ctx, deps)
		if err != nil {
			return nil, err
		}
		status, err := action(svc, ctx, principal.WorkspaceID)
		if err != nil {
			return nil, mapDriveError(ctx, deps, err)
		}
		return &driveWatchOutput{CacheControl: "private, no-store", Body: status}, nil
	}
}
