package app_test

import (
	"bufio"
	"context"
	"encoding/json"
	"net/http"
	"os"
	"path/filepath"
	"slices"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/adminstream"
	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/sse"
	"github.com/tumbleweedlabs/outpost/internal/testutil/apiclient"
)

func init() {
	registerAdminContentCheck("admin_storage_usage_sse", func(t *testing.T, f adminContentFixture) []byte {
		ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
		defer cancel()

		resp, reader := openSSEWithCookie(t, f.ti, ctx, adminEventsPath, f.adminCookie)
		defer resp.Body.Close()

		// Trigger a real storage threshold update for Alice (whose Workspace holds the planted markers).
		res, body := doJSONReq(t, f.ti, http.MethodPatch, adminUserPath+"/"+f.alice.ID+"/storage/usage",
			map[string]int64{"threshold_bytes": 1024 * 1024}, f.adminCookie, sameOriginHeaders(f.ti))
		apiclient.AssertStatus(t, res, body, http.StatusOK, "")

		for {
			ev, err := readAdminSSEEvent(reader)
			if err != nil {
				t.Fatalf("read admin storage.usage_changed SSE event: %v", err)
			}
			if ev.Event == adminstream.EventStorageUsageChanged {
				return []byte(ev.Raw)
			}
		}
	})
}

func waitForSSEEvent[T any](
	t *testing.T,
	reader *bufio.Reader,
	wantEvent string,
	match func(T) bool,
) T {
	t.Helper()
	for {
		ev, err := readAdminSSEEvent(reader)
		if err != nil {
			t.Fatalf("read SSE event waiting for %q: %v", wantEvent, err)
		}
		if ev.Event != wantEvent {
			continue
		}
		var payload T
		if err := json.Unmarshal([]byte(ev.Data), &payload); err != nil {
			t.Fatalf("unmarshal %q payload %q: %v", wantEvent, ev.Data, err)
		}
		if match == nil || match(payload) {
			return payload
		}
	}
}

func TestSSEStorageUsageChangedAndQuotaWarningLive(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	createOrdinaryDriveFolders(t, f)

	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()

	aliceResp, aliceReader := openSSEWithCookie(t, f.ti, ctx, "/api/v1/events", f.aliceCookie)
	defer aliceResp.Body.Close()
	bobResp, bobReader := openSSEWithCookie(t, f.ti, ctx, "/api/v1/events", f.bobCookie)
	defer bobResp.Body.Close()
	adminResp, adminReader := openSSEWithCookie(t, f.ti, ctx, adminEventsPath, f.adminCookie)
	defer adminResp.Body.Close()

	// 1. Admin sets Instance default threshold to 100 bytes (no warning flags change; 0 bytes used).
	res, raw := doJSONReq(t, f.ti, http.MethodPatch, "/api/v1/admin/settings/storage/threshold",
		map[string]int64{"threshold_bytes": 100}, f.adminCookie, sameOriginHeaders(f.ti))
	apiclient.AssertStatus(t, res, raw, http.StatusOK, "")

	aliceEv := waitForSSEEvent(t, aliceReader, sse.EventStorageUsageChanged, func(ev sse.StorageUsageChangedEvent) bool {
		return ev.ThresholdBytes == 100 && ev.Status == "normal"
	})
	if aliceEv.TotalBytes != 0 {
		t.Fatalf("alice storage.usage_changed = %+v, want total_bytes=0", aliceEv)
	}
	bobEv := waitForSSEEvent(t, bobReader, sse.EventStorageUsageChanged, func(ev sse.StorageUsageChangedEvent) bool {
		return ev.ThresholdBytes == 100 && ev.Status == "normal"
	})
	if bobEv.TotalBytes != 0 {
		t.Fatalf("bob storage.usage_changed = %+v, want total_bytes=0", bobEv)
	}
	adminEv := waitForSSEEvent(t, adminReader, adminstream.EventStorageUsageChanged, func(ev adminstream.AdminStorageUsageChangedEvent) bool {
		return ev.PolicyChanged && ev.WarningWorkspaces == 0 && ev.ExceededWorkspaces == 0
	})
	if adminEv.TotalBytes != 0 {
		t.Fatalf("admin storage.usage_changed = %+v, want total_bytes=0", adminEv)
	}

	// 2. Alice uploads 40 bytes (below 85%, warning flags unchanged -> storage_warnings exits early).
	filesFolder := driveItemNamed(t, listDrive(t, f.ti, f.aliceCookie, "").Items, "Files")
	successfulUpload(t, f, filesFolder.ID, "small.bin", make([]byte, 40), nil)

	waitForSSEEvent(t, aliceReader, sse.EventStorageUsageChanged, func(ev sse.StorageUsageChangedEvent) bool {
		return ev.TotalBytes == 40 && ev.ThresholdBytes == 100 && ev.Status == "normal"
	})
	adminEv = waitForSSEEvent(t, adminReader, adminstream.EventStorageUsageChanged, func(ev adminstream.AdminStorageUsageChangedEvent) bool {
		return ev.TotalBytes == 40 && slices.Contains(ev.UserIDs, f.alice.ID)
	})
	if adminEv.WarningWorkspaces != 0 || adminEv.ExceededWorkspaces != 0 {
		t.Fatalf("admin storage.usage_changed at 40B = %+v", adminEv)
	}

	// 3. Alice uploads 45 more bytes (total 85B = 85%) -> quota.warning (85) + storage.usage_changed (warning).
	successfulUpload(t, f, filesFolder.ID, "warn.bin", make([]byte, 45), nil)

	quota85 := waitForSSEEvent(t, aliceReader, sse.EventQuotaWarning, func(ev sse.QuotaWarningEvent) bool {
		return ev.ThresholdPercent == 85
	})
	if quota85.TotalBytes != 85 || quota85.ThresholdBytes != 100 || quota85.Status != "warning" {
		t.Fatalf("85%% quota.warning = %+v", quota85)
	}
	waitForSSEEvent(t, aliceReader, sse.EventStorageUsageChanged, func(ev sse.StorageUsageChangedEvent) bool {
		return ev.TotalBytes == 85 && ev.Status == "warning"
	})
	waitForSSEEvent(t, adminReader, adminstream.EventStorageUsageChanged, func(ev adminstream.AdminStorageUsageChangedEvent) bool {
		return ev.TotalBytes == 85 && ev.WarningWorkspaces == 1 && ev.ExceededWorkspaces == 0
	})

	// 4. Alice uploads 20 more bytes (total 105B >= 100%) -> quota.warning (100) + storage.usage_changed (exceeded).
	successfulUpload(t, f, filesFolder.ID, "over.bin", make([]byte, 20), nil)

	quota100 := waitForSSEEvent(t, aliceReader, sse.EventQuotaWarning, func(ev sse.QuotaWarningEvent) bool {
		return ev.ThresholdPercent == 100
	})
	if quota100.TotalBytes != 105 || quota100.ThresholdBytes != 100 || quota100.Status != "exceeded" {
		t.Fatalf("100%% quota.warning = %+v", quota100)
	}
	waitForSSEEvent(t, aliceReader, sse.EventStorageUsageChanged, func(ev sse.StorageUsageChangedEvent) bool {
		return ev.TotalBytes == 105 && ev.Status == "exceeded"
	})
	waitForSSEEvent(t, adminReader, adminstream.EventStorageUsageChanged, func(ev adminstream.AdminStorageUsageChangedEvent) bool {
		return ev.TotalBytes == 105 && ev.WarningWorkspaces == 0 && ev.ExceededWorkspaces == 1
	})

	// 5. Admin raises Alice's per-user threshold to 1000 bytes -> clears exceeded state for both Alice and Admin.
	res, raw = doJSONReq(t, f.ti, http.MethodPatch, adminUserPath+"/"+f.alice.ID+"/storage/usage",
		map[string]int64{"threshold_bytes": 1000}, f.adminCookie, sameOriginHeaders(f.ti))
	apiclient.AssertStatus(t, res, raw, http.StatusOK, "")

	waitForSSEEvent(t, aliceReader, sse.EventStorageUsageChanged, func(ev sse.StorageUsageChangedEvent) bool {
		return ev.TotalBytes == 105 && ev.ThresholdBytes == 1000 && ev.Status == "normal"
	})
	waitForSSEEvent(t, adminReader, adminstream.EventStorageUsageChanged, func(ev adminstream.AdminStorageUsageChangedEvent) bool {
		return ev.TotalBytes == 105 && ev.WarningWorkspaces == 0 && ev.ExceededWorkspaces == 0 && slices.Contains(ev.UserIDs, f.alice.ID)
	})

	// 6. Prove Bob received zero of Alice's storage/quota events by sending a Bob-scoped upload and checking the very next storage event.
	res, raw = uploadBytes(t, f.ti, uploadURL("", "bob.bin", ""), make([]byte, 12), f.bobCookie, sameOriginHeaders(f.ti))
	apiclient.AssertStatus(t, res, raw, http.StatusCreated, "")

	bobAfter := waitForSSEEvent[sse.StorageUsageChangedEvent](t, bobReader, sse.EventStorageUsageChanged, nil)
	if bobAfter.TotalBytes != 12 || bobAfter.ThresholdBytes != 100 || bobAfter.Status != "normal" {
		t.Fatalf("bob received unexpected storage.usage_changed (possible cross-workspace leak): %+v", bobAfter)
	}
	waitForSSEEvent(t, adminReader, adminstream.EventStorageUsageChanged, func(ev adminstream.AdminStorageUsageChangedEvent) bool {
		return ev.TotalBytes == 117 && slices.Contains(ev.UserIDs, f.bob.ID)
	})

	// 7. Admin storage policy update (PATCH /api/v1/admin/settings/storage) emits storage.usage_changed
	// with policy_changed=true even when usage and warning flags did not change.
	nextLocalRoot := t.TempDir()
	storageIDBytes, err := os.ReadFile(filepath.Join(f.ti.Instance.Config().LocalStorageRoot(), ".outpost-storage-id"))
	if err != nil {
		t.Fatalf("read .outpost-storage-id: %v", err)
	}
	if err := os.WriteFile(filepath.Join(nextLocalRoot, ".outpost-storage-id"), storageIDBytes, 0o600); err != nil {
		t.Fatalf("write .outpost-storage-id: %v", err)
	}
	for _, slug := range []string{"admin", "alice", "bob"} {
		if err := os.MkdirAll(filepath.Join(nextLocalRoot, "users", slug), 0o700); err != nil {
			t.Fatalf("mkdir users/%s: %v", slug, err)
		}
	}
	res, raw = doJSONReq(t, f.ti, http.MethodPatch, "/api/v1/admin/settings/storage",
		map[string]string{"local_root": nextLocalRoot}, f.adminCookie, sameOriginHeaders(f.ti))
	apiclient.AssertStatus(t, res, raw, http.StatusOK, "")

	waitForSSEEvent(t, adminReader, adminstream.EventStorageUsageChanged, func(ev adminstream.AdminStorageUsageChangedEvent) bool {
		return ev.PolicyChanged && ev.TotalBytes == 117
	})
	waitForSSEEvent(t, aliceReader, sse.EventStorageUsageChanged, func(ev sse.StorageUsageChangedEvent) bool {
		return ev.TotalBytes == 105 && ev.ThresholdBytes == 1000 && ev.Status == "normal"
	})

	// 8. Deleting a User removes their Workspace storage and notifies connected Admin streams.
	res, raw = doJSONReq(t, f.ti, http.MethodDelete, adminUserPath+"/"+f.bob.ID, nil, f.adminCookie, sameOriginHeaders(f.ti))
	apiclient.AssertStatus(t, res, raw, http.StatusNoContent, "")

	waitForSSEEvent(t, adminReader, adminstream.EventStorageUsageChanged, func(ev adminstream.AdminStorageUsageChangedEvent) bool {
		return ev.TotalBytes == 105 && ev.WarningWorkspaces == 0 && ev.ExceededWorkspaces == 0
	})
}

func TestSSEDriveWatchChangedTransitionsAndFailures(t *testing.T) {
	t.Parallel()
	f := newIsolationFixture(t)
	root := f.ti.WorkspaceStoragePath(t, f.alice.WorkspaceID)

	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()

	// Subscribe BEFORE checking watch status so if startup is still in progress,
	// we wait on the live drive.watch_changed SSE transition with zero polling/sleeps.
	aliceResp, aliceReader := openSSEWithCookie(t, f.ti, ctx, "/api/v1/events?pillars=drive", f.aliceCookie)
	defer aliceResp.Body.Close()

	res, raw := doJSONReq(t, f.ti, http.MethodGet, "/api/v1/drive/watch", nil, f.aliceCookie, nil)
	apiclient.AssertStatus(t, res, raw, http.StatusOK, "")
	if got := apiclient.Decode[drive.WatchStatus](t, raw); got.Mode != "watch" || got.State != "ready" {
		waitForSSEEvent(t, aliceReader, sse.EventDriveWatchChanged, func(ev sse.DriveWatchChangedEvent) bool {
			return ev.Mode == "watch" && ev.State == "ready"
		})
	}

	// 1. Detach Alice's Drive storage root -> watch fails and falls back to polling/failed.
	detached := filepath.Join(t.TempDir(), "detached-drive-root")
	if err := os.Rename(root, detached); err != nil {
		t.Fatalf("detach drive root: %v", err)
	}
	failedEv := waitForSSEEvent(t, aliceReader, sse.EventDriveWatchChanged, func(ev sse.DriveWatchChangedEvent) bool {
		return ev.Mode == "polling" && ev.State == "failed"
	})
	if failedEv.LastChecked == nil {
		t.Fatalf("failed drive.watch_changed omitted last_checked: %+v", failedEv)
	}

	// 2. Manual rescan while detached -> checking -> polling/failed.
	res, raw = doJSONReq(t, f.ti, http.MethodPost, "/api/v1/drive/rescan", nil, f.aliceCookie, sameOriginHeaders(f.ti))
	apiclient.AssertStatus(t, res, raw, http.StatusAccepted, "")

	waitForSSEEvent(t, aliceReader, sse.EventDriveWatchChanged, func(ev sse.DriveWatchChangedEvent) bool {
		return ev.State == "checking"
	})
	failedAgain := waitForSSEEvent(t, aliceReader, sse.EventDriveWatchChanged, func(ev sse.DriveWatchChangedEvent) bool {
		return ev.Mode == "polling" && ev.State == "failed" && ev.LastChecked != nil && ev.LastChecked.After(*failedEv.LastChecked)
	})

	// 3. Reattach root -> polling recovers and reinstalls watch/ready.
	if err := os.Rename(detached, root); err != nil {
		t.Fatalf("restore drive root: %v", err)
	}
	recoveredEv := waitForSSEEvent(t, aliceReader, sse.EventDriveWatchChanged, func(ev sse.DriveWatchChangedEvent) bool {
		return ev.Mode == "watch" && ev.State == "ready"
	})
	if recoveredEv.LastChecked == nil || !recoveredEv.LastChecked.After(*failedAgain.LastChecked) {
		t.Fatalf("recovered drive.watch_changed = %+v, want last_checked after %v", recoveredEv, failedAgain.LastChecked)
	}
}
