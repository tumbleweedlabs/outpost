package app

import (
	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/settings"
)

// NewWorkspaceStorageBridge exposes the internal bridge constructor to package app_test.
func NewWorkspaceStorageBridge(driveSvc *drive.Service, settingsSvc *settings.Service) auth.WorkspaceStorageLifecycle {
	return newWorkspaceStorageBridge(driveSvc, settingsSvc)
}
