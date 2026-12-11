package drive

import (
	"context"
	"encoding/json"
	"errors"
	"io/fs"
	"syscall"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/crypto"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
	"github.com/tumbleweedlabs/outpost/internal/testutil/fakes3"
)

type mountInfo struct {
	fs.FileInfo
	stat *syscall.Stat_t
}

func (i mountInfo) Sys() any { return i.stat }

func TestStorageBindingIgnoresMountDeviceNumber(t *testing.T) {
	t.Parallel()
	dir := localDirectory{configuredPath: "/mnt/workspace", path: "/mnt/workspace"}
	dir.info = mountInfo{stat: &syscall.Stat_t{Dev: 10, Ino: 42}}
	before := dir.binding()
	dir.info = mountInfo{stat: &syscall.Stat_t{Dev: 11, Ino: 42}}
	if after := dir.binding(); before != after {
		t.Fatalf("mount device change changed the binding: %+v != %+v", before, after)
	}
}

func TestResolveS3WorkspaceForReadColdCacheFallback(t *testing.T) {
	t.Parallel()
	for _, defaultBackend := range []string{StorageBackendLocal, StorageBackendS3} {
		t.Run("default_"+defaultBackend, func(t *testing.T) {
			t.Parallel()
			ctx := context.Background()
			dataDir := t.TempDir()
			fc := clock.NewFake(time.Date(2026, 4, 1, 12, 0, 0, 0, time.UTC))
			s3 := fakes3.New(t, fakes3.TestAccessKey, fakes3.TestSecretKey, fakes3.TestRegion, "default-bucket", "override-bucket")

			store, err := db.Open(ctx, db.OpenOptions{DataDir: dataDir, Clock: fc})
			if err != nil {
				t.Fatalf("db.Open: %v", err)
			}
			t.Cleanup(func() { _ = store.Close() })
			if err := store.Migrate(ctx); err != nil {
				t.Fatalf("db.Migrate: %v", err)
			}
			ring, err := crypto.LoadKeyRing("", "", dataDir)
			if err != nil {
				t.Fatalf("LoadKeyRing: %v", err)
			}
			cryptoSvc, err := crypto.NewService(store, ring, fc)
			if err != nil {
				t.Fatalf("crypto.NewService: %v", err)
			}
			t.Cleanup(cryptoSvc.Close)

			env := map[string]string{"OUTPOST_DATA_DIR": dataDir}
			if defaultBackend == StorageBackendS3 {
				env["OUTPOST_STORAGE_BACKEND"] = StorageBackendS3
				env["OUTPOST_STORAGE_S3_ENDPOINT"] = s3.URL()
				env["OUTPOST_STORAGE_S3_BUCKET"] = "default-bucket"
				env["OUTPOST_STORAGE_S3_REGION"] = fakes3.TestRegion
				env["OUTPOST_STORAGE_S3_ACCESS_KEY_ID"] = fakes3.TestAccessKey
				env["OUTPOST_STORAGE_S3_SECRET_ACCESS_KEY"] = fakes3.TestSecretKey
			}
			cfg, err := config.Resolve(config.Input{Env: env})
			if err != nil {
				t.Fatalf("config.Resolve: %v", err)
			}
			syncSvc := wsync.NewService(store, fc)
			svc, err := OpenWithOptions(ctx, Options{
				Config:       cfg,
				Store:        store,
				Crypto:       cryptoSvc,
				Clock:        fc,
				Sync:         syncSvc,
				S3HTTPClient: s3.Client(),
			})
			if err != nil {
				t.Fatalf("drive.OpenWithOptions: %v", err)
			}
			t.Cleanup(func() { _ = svc.Close() })

			writeTrue, deleteTrue, pathStyle := true, true, true
			ak, sk := fakes3.TestAccessKey, fakes3.TestSecretKey
			prepared, err := svc.PrepareNewWorkspaceStorage(ctx, WorkspaceStorageUpdate{
				Backend: StorageBackendS3,
				S3: &WorkspaceS3Patch{
					Write:           &writeTrue,
					Delete:          &deleteTrue,
					Endpoint:        s3.URL(),
					Region:          fakes3.TestRegion,
					Bucket:          "override-bucket",
					Prefix:          "custom",
					PathStyle:       &pathStyle,
					AccessKeyID:     &ak,
					SecretAccessKey: &sk,
				},
			}, "", nil)
			if err != nil {
				t.Fatalf("PrepareNewWorkspaceStorage: %v", err)
			}

			userID, err := id.New(id.PrefixUser)
			if err != nil {
				t.Fatal(err)
			}
			wsID := "wsp_cold_" + defaultBackend
			now := db.FormatTime(fc.Now())
			if err := store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
				if _, err := q.InsertUser(ctx, sqlcgen.InsertUserParams{
					ID: userID, Email: "cold@example.test", Username: "cold", DisplayName: "cold",
					Status: "active", StorageSlug: "cold", CreatedAt: now, UpdatedAt: now,
				}); err != nil {
					return err
				}
				if _, err := q.InsertWorkspace(ctx, sqlcgen.InsertWorkspaceParams{
					ID: wsID, UserID: userID, CreatedAt: now,
				}); err != nil {
					return err
				}
				if err := cryptoSvc.EnsureUserDEKTx(ctx, q, userID); err != nil {
					return err
				}
				_, err := svc.ProvisionNewWithStorageTx(ctx, q, userID, wsID, "cold", prepared, "", nil)
				return err
			}); err != nil {
				t.Fatalf("WriteTx: %v", err)
			}

			// Cache is strictly cold before runS3Seed runs.
			if _, ok := svc.workspaceS3.Load(wsID); ok {
				t.Fatal("expected workspaceS3 cache to be cold before runS3Seed")
			}

			payload, err := json.Marshal(prepared.s3Target.bindingKey())
			if err != nil {
				t.Fatal(err)
			}
			if err := svc.runS3Seed(ctx, jobs.RunContext{Job: jobs.Job{WorkspaceID: wsID, Payload: payload}}); err != nil {
				t.Fatalf("runS3Seed(cold cache): %v", err)
			}

			// Seed must have populated workspaceS3 cache from SQLite and created custom/Notes/.
			cached, ok := svc.workspaceS3.Load(wsID)
			if !ok {
				t.Fatal("expected runS3Seed to populate workspaceS3 cache via SQLite fallback")
			}
			gotTarget := cached.(s3WorkspaceTarget)
			if gotTarget.cfg.Bucket != "override-bucket" || gotTarget.prefix != "custom" || gotTarget.permissions != s3Delete {
				t.Fatalf("unexpected cached S3 target: %+v", gotTarget)
			}
			if _, exists := s3.Object("override-bucket", "custom/Notes/"); !exists {
				t.Fatal("expected runS3Seed to create override-bucket/custom/Notes/")
			}
		})
	}
}

func TestProvisionNewWithStorageTxRechecksOverlapAtomically(t *testing.T) {
	t.Parallel()
	ctx := context.Background()
	dataDir := t.TempDir()
	fc := clock.NewFake(time.Date(2026, 4, 1, 12, 0, 0, 0, time.UTC))
	s3 := fakes3.New(t, fakes3.TestAccessKey, fakes3.TestSecretKey, fakes3.TestRegion, "race-bucket")

	store, err := db.Open(ctx, db.OpenOptions{DataDir: dataDir, Clock: fc})
	if err != nil {
		t.Fatalf("db.Open: %v", err)
	}
	t.Cleanup(func() { _ = store.Close() })
	if err := store.Migrate(ctx); err != nil {
		t.Fatalf("db.Migrate: %v", err)
	}
	ring, err := crypto.LoadKeyRing("", "", dataDir)
	if err != nil {
		t.Fatalf("LoadKeyRing: %v", err)
	}
	cryptoSvc, err := crypto.NewService(store, ring, fc)
	if err != nil {
		t.Fatalf("crypto.NewService: %v", err)
	}
	t.Cleanup(cryptoSvc.Close)
	cfg, err := config.Resolve(config.Input{Env: map[string]string{"OUTPOST_DATA_DIR": dataDir}})
	if err != nil {
		t.Fatalf("config.Resolve: %v", err)
	}
	svc, err := OpenWithOptions(ctx, Options{
		Config:       cfg,
		Store:        store,
		Crypto:       cryptoSvc,
		Clock:        fc,
		Sync:         wsync.NewService(store, fc),
		S3HTTPClient: s3.Client(),
	})
	if err != nil {
		t.Fatalf("drive.OpenWithOptions: %v", err)
	}
	t.Cleanup(func() { _ = svc.Close() })

	insertProvision := func(username, wsID string, prepared *PreparedWorkspaceStorage) error {
		userID, err := id.New(id.PrefixUser)
		if err != nil {
			return err
		}
		now := db.FormatTime(fc.Now())
		var postCommit func()
		err = store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			if _, err := q.InsertUser(ctx, sqlcgen.InsertUserParams{
				ID: userID, Email: username + "@example.test", Username: username, DisplayName: username,
				Status: "active", StorageSlug: username, CreatedAt: now, UpdatedAt: now,
			}); err != nil {
				return err
			}
			if _, err := q.InsertWorkspace(ctx, sqlcgen.InsertWorkspaceParams{
				ID: wsID, UserID: userID, CreatedAt: now,
			}); err != nil {
				return err
			}
			if err := cryptoSvc.EnsureUserDEKTx(ctx, q, userID); err != nil {
				return err
			}
			var perr error
			postCommit, perr = svc.ProvisionNewWithStorageTx(ctx, q, userID, wsID, username, prepared, "", nil)
			return perr
		})
		if err == nil && postCommit != nil {
			postCommit()
		}
		return err
	}

	// 1. Local: two assignments prepared concurrently before either commits; the second must fail inside WriteTx.
	sharedLocal := t.TempDir()
	localA, err := svc.PrepareNewWorkspaceStorage(ctx, WorkspaceStorageUpdate{Backend: StorageBackendLocal, LocalRoot: sharedLocal}, "", nil)
	if err != nil {
		t.Fatalf("PrepareNewWorkspaceStorage(localA): %v", err)
	}
	localB, err := svc.PrepareNewWorkspaceStorage(ctx, WorkspaceStorageUpdate{Backend: StorageBackendLocal, LocalRoot: sharedLocal}, "", nil)
	if err != nil {
		t.Fatalf("PrepareNewWorkspaceStorage(localB): %v", err)
	}
	if err := insertProvision("locala", "wsp_locala", localA); err != nil {
		t.Fatalf("insertProvision(localA): %v", err)
	}
	if err := insertProvision("localb", "wsp_localb", localB); !errors.Is(err, ErrStorageOverlap) {
		t.Fatalf("insertProvision(localB) = %v, want ErrStorageOverlap", err)
	}

	// 2. S3: two assignments prepared concurrently for overlapping prefixes before either commits; the second must fail inside WriteTx.
	pathStyle := true
	ak, sk := fakes3.TestAccessKey, fakes3.TestSecretKey
	s3A, err := svc.PrepareNewWorkspaceStorage(ctx, WorkspaceStorageUpdate{
		Backend: StorageBackendS3,
		S3: &WorkspaceS3Patch{
			Endpoint: s3.URL(), Region: fakes3.TestRegion, Bucket: "race-bucket", Prefix: "team",
			PathStyle: &pathStyle, AccessKeyID: &ak, SecretAccessKey: &sk,
		},
	}, "", nil)
	if err != nil {
		t.Fatalf("PrepareNewWorkspaceStorage(s3A): %v", err)
	}
	s3B, err := svc.PrepareNewWorkspaceStorage(ctx, WorkspaceStorageUpdate{
		Backend: StorageBackendS3,
		S3: &WorkspaceS3Patch{
			Endpoint: s3.URL(), Region: fakes3.TestRegion, Bucket: "race-bucket", Prefix: "team/nested",
			PathStyle: &pathStyle, AccessKeyID: &ak, SecretAccessKey: &sk,
		},
	}, "", nil)
	if err != nil {
		t.Fatalf("PrepareNewWorkspaceStorage(s3B): %v", err)
	}
	if err := insertProvision("s3a", "wsp_s3a", s3A); err != nil {
		t.Fatalf("insertProvision(s3A): %v", err)
	}
	if err := insertProvision("s3b", "wsp_s3b", s3B); !errors.Is(err, ErrStorageOverlap) {
		t.Fatalf("insertProvision(s3B) = %v, want ErrStorageOverlap", err)
	}
}
