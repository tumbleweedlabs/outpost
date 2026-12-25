package drive

import (
	"fmt"
	"sync"
	"sync/atomic"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
)

func TestNotesReadPathsExecuteConcurrentlyUnderRWMutex(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	service := newWatchTestService(t)
	ws := provisionWatchTestWorkspace(t, service, "concurrent-readers")

	var created []NoteDocument
	for i := range 4 {
		doc, err := service.CreateNote(ctx, ws.WorkspaceID, "", fmt.Sprintf("Note-%02d.md", i),
			[]byte(fmt.Sprintf("# Note %d\n\nBody text for note %d.\n", i, i)), NoteCreateOptions{})
		if err != nil {
			t.Fatalf("CreateNote %d: %v", i, err)
		}
		created = append(created, doc)
	}

	// Drain and stop the background thumbnail worker pool queued by CreateNote
	// so an asynchronous exclusive lockWorkspace call from thumbnail generation
	// cannot park between readers arriving at the barrier below.
	service.previews.Close()

	// Clear cached previews so ListNotes(Preview: true) exercises live
	// openWorkspaceStorage under the shared workspace read lock.
	if _, err := service.store.Writer().ExecContext(ctx,
		`UPDATE note_metadata SET preview_markdown = NULL WHERE workspace_id = ?`, ws.WorkspaceID); err != nil {
		t.Fatalf("clear cached previews: %v", err)
	}

	// Deterministic 3-way barrier inside rLockWorkspace: if any of
	// ListNotes?preview=true, GetNotesBatch, or GetNote acquired an exclusive
	// write lock instead of a shared read lock, the first caller would block
	// waiting for the others to enter the lock and deadlock (caught by go test).
	const readers = 3
	var entered atomic.Int32
	allInside := make(chan struct{})

	rlockHook := func(workspaceID string) func() {
		if workspaceID != ws.WorkspaceID {
			return nil
		}
		if entered.Add(1) == readers {
			close(allInside)
		}
		select {
		case <-allInside:
		case <-ctx.Done():
		}
		return nil
	}
	service.onWorkspaceRLock.Store(&rlockHook)
	t.Cleanup(func() { service.onWorkspaceRLock.Store(nil) })

	batchIDs := make([]string, len(created))
	for i, doc := range created {
		batchIDs[i] = doc.ID
	}

	var (
		wg       sync.WaitGroup
		listRes  NoteList
		batchRes NoteBatch
		docRes   NoteDocument
		listErr  error
		batchErr error
		docErr   error
	)

	wg.Add(readers)
	go func() {
		defer wg.Done()
		listRes, listErr = service.ListNotes(ctx, ws.WorkspaceID, NoteListOptions{
			Preview: true,
			Limit:   50,
		})
	}()
	go func() {
		defer wg.Done()
		batchRes, batchErr = service.GetNotesBatch(ctx, ws.WorkspaceID, batchIDs)
	}()
	go func() {
		defer wg.Done()
		docRes, docErr = service.GetNote(ctx, ws.WorkspaceID, created[0].ID)
	}()
	wg.Wait()

	if got := entered.Load(); got != readers {
		t.Fatalf("readers did not all enter RLock concurrently: entered=%d, want %d", got, readers)
	}
	if listErr != nil {
		t.Fatalf("ListNotes(Preview: true) failed: %v", listErr)
	}
	if len(listRes.Items) != len(created) {
		t.Fatalf("ListNotes returned %d items, want %d", len(listRes.Items), len(created))
	}
	for _, item := range listRes.Items {
		if item.PreviewMarkdown == "" {
			t.Fatalf("ListNotes(Preview: true) missing fallback preview for %s", item.Name)
		}
	}
	if batchErr != nil {
		t.Fatalf("GetNotesBatch failed: %v", batchErr)
	}
	if len(batchRes.Items) != len(created) || len(batchRes.MissingIDs) != 0 {
		t.Fatalf("GetNotesBatch items=%d missing=%v, want %d items", len(batchRes.Items), batchRes.MissingIDs, len(created))
	}
	if docErr != nil {
		t.Fatalf("GetNote failed: %v", docErr)
	}
	if docRes.ID != created[0].ID || docRes.Content != created[0].Content {
		t.Fatalf("GetNote = %+v, want %+v", docRes, created[0])
	}
}

func TestNotesRWMutexExcludesWritersDuringConcurrentReads(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	service := newWatchTestService(t)
	ws := provisionWatchTestWorkspace(t, service, "rwmutex-mixed")

	seed, err := service.CreateNote(ctx, ws.WorkspaceID, "", "Shared.md", []byte("# Shared\n\nInitial.\n"), NoteCreateOptions{})
	if err != nil {
		t.Fatalf("CreateNote seed: %v", err)
	}

	var (
		activeReaders atomic.Int32
		writerOverlap atomic.Int32
		writeCount    atomic.Int32
		readCount     atomic.Int32
	)
	rlockHook := func(workspaceID string) func() {
		if workspaceID != ws.WorkspaceID {
			return nil
		}
		activeReaders.Add(1)
		readCount.Add(1)
		return func() {
			activeReaders.Add(-1)
		}
	}
	lockHook := func(workspaceID string) {
		if workspaceID != ws.WorkspaceID {
			return
		}
		writeCount.Add(1)
		if activeReaders.Load() != 0 {
			writerOverlap.Add(1)
		}
	}
	service.onWorkspaceRLock.Store(&rlockHook)
	service.onWorkspaceLock.Store(&lockHook)
	t.Cleanup(func() {
		service.onWorkspaceRLock.Store(nil)
		service.onWorkspaceLock.Store(nil)
	})

	start := make(chan struct{})
	var wg sync.WaitGroup
	errs := make(chan error, 32)

	for i := range 6 {
		wg.Add(1)
		go func(n int) {
			defer wg.Done()
			<-start
			for range 5 {
				if _, err := service.ListNotes(ctx, ws.WorkspaceID, NoteListOptions{Preview: true, Limit: 50}); err != nil {
					errs <- fmt.Errorf("ListNotes worker %d: %w", n, err)
					return
				}
				if _, err := service.GetNotesBatch(ctx, ws.WorkspaceID, []string{seed.ID}); err != nil {
					errs <- fmt.Errorf("GetNotesBatch worker %d: %w", n, err)
					return
				}
				if _, err := service.GetNote(ctx, ws.WorkspaceID, seed.ID); err != nil {
					errs <- fmt.Errorf("GetNote worker %d: %w", n, err)
					return
				}
			}
		}(i)
	}

	for i := range 3 {
		wg.Add(1)
		go func(n int) {
			defer wg.Done()
			<-start
			for j := range 3 {
				name := fmt.Sprintf("Writer-%d-%d.md", n, j)
				if _, err := service.CreateNote(ctx, ws.WorkspaceID, "", name, []byte("# Created\n"), NoteCreateOptions{}); err != nil {
					errs <- fmt.Errorf("CreateNote %s: %w", name, err)
					return
				}
			}
		}(i)
	}

	close(start)
	wg.Wait()
	close(errs)

	for err := range errs {
		t.Fatal(err)
	}
	if writerOverlap.Load() != 0 {
		t.Fatalf("writer acquired lock while %d reader overlap(s) were active", writerOverlap.Load())
	}
	if readCount.Load() == 0 || writeCount.Load() == 0 {
		t.Fatalf("expected both reads (%d) and writes (%d) to acquire the workspace lock", readCount.Load(), writeCount.Load())
	}
	// Sanity check all created notes are indexed.
	rows, err := service.store.Queries().ListNotesInRegisteredFolders(ctx, sqlcgen.ListNotesInRegisteredFoldersParams{
		HasTagFilter: 0, TagPathsJson: "[]", WorkspaceID: ws.WorkspaceID, PinFirst: 1, SortBy: "modified", PageSize: 50,
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(rows) != 10 {
		t.Fatalf("total indexed notes = %d, want 10 (1 seed + 9 created)", len(rows))
	}

	// Stop background workers (e.g. thumbnail preview pool) before asserting
	// every lock reference has been cleaned up.
	service.onWorkspaceRLock.Store(nil)
	service.onWorkspaceLock.Store(nil)
	if err := service.Close(); err != nil {
		t.Fatalf("service.Close: %v", err)
	}
	service.mutationLocksMu.Lock()
	remaining := len(service.mutationLocks)
	service.mutationLocksMu.Unlock()
	if remaining != 0 {
		t.Fatalf("mutationLocks has %d leaked entries after all holders released", remaining)
	}
}
