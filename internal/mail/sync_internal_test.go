package mail

import (
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/jobs"
)

// A sync the User asks for while one is running may come after that run
// already read the folders it changed, so the running sync runs again when
// it ends. One that is only queued has read nothing yet and covers it.
func TestEnqueueAccountSyncDuringARunningSyncRunsItAgain(t *testing.T) {
	t.Parallel()
	f := newThreadFixture(t)
	mgr, err := jobs.NewManager(jobs.Options{Store: f.store, Clock: f.svc.clock})
	if err != nil {
		t.Fatal(err)
	}
	f.svc.jobs = mgr
	acct := f.account(f.ws)
	var userID string
	if err := f.store.Reader().QueryRowContext(t.Context(), `SELECT user_id FROM workspaces WHERE id = ?`, f.ws).Scan(&userID); err != nil {
		t.Fatal(err)
	}

	queued, err := f.svc.EnqueueAccountSync(t.Context(), f.ws, userID, acct)
	if err != nil {
		t.Fatal(err)
	}
	again, err := f.svc.EnqueueAccountSync(t.Context(), f.ws, userID, acct)
	if err != nil {
		t.Fatal(err)
	}
	if again.ID != queued.ID {
		t.Fatalf("second request got job %s, want the queued %s", again.ID, queued.ID)
	}
	if f.svc.takeSyncDirty(acct) {
		t.Fatal("a request while the sync is only queued asked for another run")
	}

	f.exec(`UPDATE jobs SET status = 'running' WHERE id = ?`, queued.ID)
	running, err := f.svc.EnqueueAccountSync(t.Context(), f.ws, userID, acct)
	if err != nil {
		t.Fatal(err)
	}
	if running.ID != queued.ID || running.Status != jobs.StatusRunning {
		t.Fatalf("request during the run got job %s (%s), want the running %s", running.ID, running.Status, queued.ID)
	}
	if !f.svc.takeSyncDirty(acct) {
		t.Fatal("a request while the sync is running did not ask for another run")
	}
}
