package backup

import "context"

// Crash points for RestoreStoppingAt.
const (
	CrashAfterDatabaseMoved     = crashAfterDatabaseMoved
	CrashAfterSnapshotPlaced    = crashAfterSnapshotPlaced
	CrashAfterScratchpadsSynced = crashAfterScratchpadsSynced
)

// RestoreStoppingAt runs Restore but stops at point as if the process died
// there, leaving the data directory exactly as a crash would.
func RestoreStoppingAt(ctx context.Context, opts RestoreOptions, point string) error {
	_, err := restore(ctx, opts, point)
	return err
}
