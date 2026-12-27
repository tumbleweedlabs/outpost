package db

import (
	"context"
	"database/sql"
	"testing"
)

func TestStoreShrinkMemoryReclaimsIdleReadersWhileWriterBusy(t *testing.T) {
	t.Parallel()

	ctx := context.Background()
	store, err := Open(ctx, OpenOptions{DataDir: t.TempDir()})
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	t.Cleanup(func() { _ = store.Close() })

	const poolSize = 4
	store.Reader().SetMaxOpenConns(poolSize)
	store.Reader().SetMaxIdleConns(poolSize)

	// Populate all 4 reader connections, then hold all 4.
	held := make([]*sql.Conn, 0, poolSize)
	for i := range poolSize {
		conn, err := store.Reader().Conn(ctx)
		if err != nil {
			t.Fatalf("hold reader conn %d: %v", i, err)
		}
		held = append(held, conn)
	}
	defer func() {
		for _, conn := range held {
			_ = conn.Close()
		}
	}()

	if _, readers := store.shrinkMemory(ctx); readers != 0 {
		t.Fatalf("readers shrank with all connections held = %d, want 0", readers)
	}

	// Release one reader so 1 is idle and 3 are held.
	if err := held[poolSize-1].Close(); err != nil {
		t.Fatalf("release one reader conn: %v", err)
	}
	held = held[:poolSize-1]

	writerShrank, readersShrank := store.shrinkMemory(ctx)
	if !writerShrank || readersShrank != 1 {
		t.Fatalf("shrinkMemory with 1 idle reader = (writer=%v, readers=%d), want (true, 1)", writerShrank, readersShrank)
	}

	// Hold the single writer connection; shrinkMemory must not starve the idle
	// reader connection behind the writer timeout.
	writerConn, err := store.Writer().Conn(ctx)
	if err != nil {
		t.Fatalf("hold writer conn: %v", err)
	}
	defer func() { _ = writerConn.Close() }()

	busyWriterShrank, busyReadersShrank := store.shrinkMemory(ctx)
	if busyWriterShrank {
		t.Fatalf("shrinkMemory reported writerShrank=true while writer connection was held")
	}
	if busyReadersShrank != 1 {
		t.Fatalf("shrinkMemory with busy writer shrank %d idle readers, want 1", busyReadersShrank)
	}
}
