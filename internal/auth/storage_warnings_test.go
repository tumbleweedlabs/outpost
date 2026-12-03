package auth

import (
	"slices"
	"strings"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
)

func TestStorageThresholdsReachedMatchesStatus(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name       string
		total      int64
		threshold  int64
		want85     bool
		want100    bool
		wantStatus string
	}{
		{"unlimited", 1000, 0, false, false, "unlimited"},
		{"negative threshold treated as unlimited", 1000, -1, false, false, "unlimited"},
		{"20B at 16B (80%)", 16, 20, false, false, "normal"},
		{"20B at 17B (85%)", 17, 20, true, false, "warning"},
		{"20B at 19B (95%)", 19, 20, true, false, "warning"},
		{"20B at 20B (100%)", 20, 20, true, true, "exceeded"},
		{"20B at 25B (125%)", 25, 20, true, true, "exceeded"},
		{"1B at 0B", 0, 1, false, false, "normal"},
		{"1B at 1B hits both", 1, 1, true, true, "exceeded"},
		{"100B at 84B", 84, 100, false, false, "normal"},
		{"100B at 85B", 85, 100, true, false, "warning"},
		{"100B at 99B", 99, 100, true, false, "warning"},
		{"100B at 100B", 100, 100, true, true, "exceeded"},
		{"max threshold below 85%", (config.MaxStorageThresholdBytes*85+99)/100 - 1, config.MaxStorageThresholdBytes, false, false, "normal"},
		{"max threshold at 85%", (config.MaxStorageThresholdBytes*85 + 99) / 100, config.MaxStorageThresholdBytes, true, false, "warning"},
		{"max threshold at 100%", config.MaxStorageThresholdBytes, config.MaxStorageThresholdBytes, true, true, "exceeded"},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			got85, got100 := storageThresholdsReached(tc.total, tc.threshold)
			if got85 != tc.want85 || got100 != tc.want100 {
				t.Fatalf("storageThresholdsReached(%d, %d) = (%v, %v), want (%v, %v)",
					tc.total, tc.threshold, got85, got100, tc.want85, tc.want100)
			}
			if tc.threshold >= 0 {
				if status := thresholdStatus(tc.total, tc.threshold); status != tc.wantStatus {
					t.Fatalf("thresholdStatus(%d, %d) = %q, want %q", tc.total, tc.threshold, status, tc.wantStatus)
				}
			}
		})
	}
}

func TestBuildStorageWarningRecipients(t *testing.T) {
	t.Parallel()

	t.Run("active owner and multiple admins deduplicated case-insensitively", func(t *testing.T) {
		t.Parallel()
		owner := sqlcgen.GetWorkspaceOwnerForWarningRow{
			Email:  "Alice@Example.Test",
			Status: "active",
		}
		got := buildStorageWarningRecipients(owner, []string{"admin@example.test", "alice@example.test", "ops@example.test"})
		want := []string{"Alice@Example.Test", "admin@example.test", "ops@example.test"}
		if !slices.Equal(got, want) {
			t.Fatalf("recipients = %v, want %v", got, want)
		}
	})

	t.Run("suspended owner omitted while active admins still notified", func(t *testing.T) {
		t.Parallel()
		owner := sqlcgen.GetWorkspaceOwnerForWarningRow{
			Email:  "suspended@example.test",
			Status: "suspended",
		}
		got := buildStorageWarningRecipients(owner, []string{"admin@example.test"})
		want := []string{"admin@example.test"}
		if !slices.Equal(got, want) {
			t.Fatalf("recipients = %v, want %v", got, want)
		}
	})
}

func TestComposeStorageWarningEmail(t *testing.T) {
	t.Parallel()

	owner := sqlcgen.GetWorkspaceOwnerForWarningRow{
		Username:    "alice",
		DisplayName: "Alice Example",
	}

	subj85, body85 := composeStorageWarningEmail("Home Outpost", owner, storageWarningEmailPayload{
		ThresholdPercent: 85,
		TotalBytes:       850_000_000,
		ThresholdBytes:   1_000_000_000,
	})
	if !strings.Contains(subj85, "Home Outpost") || !strings.Contains(subj85, "Alice Example (alice)") || !strings.Contains(subj85, "85%") {
		t.Fatalf("unexpected 85%% subject: %q", subj85)
	}
	for _, want := range []string{"85%", "850 MB", "1 GB", "Uploads are not blocked"} {
		if !strings.Contains(body85, want) {
			t.Fatalf("85%% body missing %q:\n%s", want, body85)
		}
	}

	subj100, body100 := composeStorageWarningEmail("Outpost", sqlcgen.GetWorkspaceOwnerForWarningRow{
		Username: "bob",
	}, storageWarningEmailPayload{
		ThresholdPercent: 100,
		TotalBytes:       21,
		ThresholdBytes:   20,
	})
	if !strings.Contains(subj100, "bob") || !strings.Contains(subj100, "100%") {
		t.Fatalf("unexpected 100%% subject: %q", subj100)
	}
	for _, want := range []string{"100%", "21 B", "105%", "20 B", "Uploads are not blocked"} {
		if !strings.Contains(body100, want) {
			t.Fatalf("100%% body missing %q:\n%s", want, body100)
		}
	}
}
