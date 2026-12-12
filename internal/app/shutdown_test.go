package app_test

import (
	"context"
	"sync"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/jobs"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

func TestServeDrainsRunningJob(t *testing.T) {
	t.Parallel()
	started := make(chan struct{})
	release := make(chan struct{})
	finish := sync.OnceFunc(func() { close(release) })
	const kind = "test.drain"
	ti := testutil.NewTestInstance(t,
		testutil.WithEnv(map[string]string{"OUTPOST_LISTEN_ADDR": "127.0.0.1:0"}),
		testutil.WithJobRegistrar(func(m *jobs.Manager) error {
			return m.Register(kind, jobs.PoolIO, func(ctx context.Context, _ jobs.RunContext) error {
				close(started)
				select {
				case <-release:
					return nil
				case <-ctx.Done():
					return ctx.Err()
				}
			})
		}),
	)
	ctx, cancel := context.WithCancel(t.Context())
	done := make(chan struct{})
	var serveErr error
	go func() {
		defer close(done)
		serveErr = ti.Instance.Serve(ctx, nil)
	}()
	t.Cleanup(func() {
		finish()
		cancel()
		<-done
	})

	job, err := ti.Jobs.Enqueue(t.Context(), jobs.EnqueueInput{Kind: kind})
	if err != nil {
		t.Fatal(err)
	}
	select {
	case <-started:
	case <-time.After(30 * time.Second):
		t.Fatal("job did not start")
	}

	cancel()
	waitUntilApp(t, func() bool { return !ti.Instance.IsReady(t.Context()) }, "Instance begins shutdown")
	select {
	case <-done:
		t.Fatal("Serve returned while a job was still running")
	case <-time.After(50 * time.Millisecond):
	}
	finish()
	select {
	case <-done:
		if serveErr != nil {
			t.Fatalf("serve shutdown: %v", serveErr)
		}
	case <-time.After(30 * time.Second):
		t.Fatal("Serve did not return after the job completed")
	}
	result, err := ti.Jobs.GetJob(t.Context(), job.ID)
	if err != nil || result.Status != jobs.StatusSucceeded {
		t.Fatalf("job did not persist completion during shutdown: %s, %v", result.Status, err)
	}
}
