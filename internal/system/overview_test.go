package system

import (
	"context"
	"errors"
	"math"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/drive"
)

func TestDatabaseSizeBytes(t *testing.T) {
	t.Parallel()

	dir := t.TempDir()
	dbPath := filepath.Join(dir, "outpost.db")

	if got := DatabaseSizeBytes(""); got != 0 {
		t.Fatalf("empty path size = %d, want 0", got)
	}
	if got := DatabaseSizeBytes(dbPath); got != 0 {
		t.Fatalf("missing db size = %d, want 0", got)
	}

	if err := os.WriteFile(dbPath, make([]byte, 4096), 0o600); err != nil {
		t.Fatalf("write db: %v", err)
	}
	if got := DatabaseSizeBytes(dbPath); got != 4096 {
		t.Fatalf("db-only size = %d, want 4096", got)
	}

	if err := os.WriteFile(dbPath+"-wal", make([]byte, 1024), 0o600); err != nil {
		t.Fatalf("write wal: %v", err)
	}
	if err := os.WriteFile(dbPath+"-shm", make([]byte, 512), 0o600); err != nil {
		t.Fatalf("write shm: %v", err)
	}
	if got := DatabaseSizeBytes(dbPath); got != 4096+1024+512 {
		t.Fatalf("db+wal+shm size = %d, want %d", got, 4096+1024+512)
	}
}

func TestDirectorySizeBytes(t *testing.T) {
	t.Parallel()

	root := t.TempDir()
	missing := filepath.Join(root, "does-not-exist")
	if got := DirectorySizeBytes(missing); got != 0 {
		t.Fatalf("missing dir size = %d, want 0", got)
	}
	if got := DirectorySizeBytes(""); got != 0 {
		t.Fatalf("empty dir size = %d, want 0", got)
	}

	backups := filepath.Join(root, "backups")
	if err := os.MkdirAll(filepath.Join(backups, "scheduled"), 0o750); err != nil {
		t.Fatalf("mkdir scheduled: %v", err)
	}
	if err := os.MkdirAll(filepath.Join(backups, "pre-migration"), 0o750); err != nil {
		t.Fatalf("mkdir pre-migration: %v", err)
	}
	if got := DirectorySizeBytes(backups); got != 0 {
		t.Fatalf("empty backups dir size = %d, want 0", got)
	}

	if err := os.WriteFile(filepath.Join(backups, "scheduled", "a.tar.gz"), make([]byte, 1500), 0o600); err != nil {
		t.Fatalf("write a: %v", err)
	}
	if err := os.WriteFile(filepath.Join(backups, "pre-migration", "b.db"), make([]byte, 2500), 0o600); err != nil {
		t.Fatalf("write b: %v", err)
	}

	// Symlinks outside the folder must not be counted.
	outside := filepath.Join(root, "outside.bin")
	if err := os.WriteFile(outside, make([]byte, 9999), 0o600); err != nil {
		t.Fatalf("write outside: %v", err)
	}
	if err := os.Symlink(outside, filepath.Join(backups, "link.bin")); err != nil {
		t.Fatalf("symlink: %v", err)
	}

	if got := DirectorySizeBytes(backups); got != 4000 {
		t.Fatalf("backups dir size = %d, want 4000", got)
	}
}

func TestDetectMediaTools(t *testing.T) {
	t.Parallel()

	stubLook := func(present ...string) LookPathFunc {
		set := make(map[string]bool, len(present))
		for _, p := range present {
			set[p] = true
		}
		return func(name string) (string, error) {
			if set[name] {
				return "/usr/bin/" + name, nil
			}
			return "", errors.New("not found")
		}
	}

	t.Run("linux all present with prlimit", func(t *testing.T) {
		tools := DetectMediaTools("linux", stubLook("prlimit", "ffmpeg", "ffprobe", "vips", "vipsheader", "pdftoppm", "pdftotext"))
		if len(tools) != 3 {
			t.Fatalf("len(tools) = %d, want 3", len(tools))
		}
		for _, tool := range tools {
			if !tool.Found || !tool.Active {
				t.Fatalf("expected %s found+active, got %+v", tool.Name, tool)
			}
		}
	})

	t.Run("linux partial and missing", func(t *testing.T) {
		tools := DetectMediaTools("linux", stubLook("prlimit", "ffmpeg", "vips"))
		if tools[0].Name != "ffmpeg" || !tools[0].Found || !tools[0].Active {
			t.Fatalf("ffmpeg = %+v, want found+active (without ffprobe)", tools[0])
		}
		if tools[1].Name != "libvips" || tools[1].Found || tools[1].Active {
			t.Fatalf("libvips = %+v, want missing when vipsheader absent", tools[1])
		}
		if tools[2].Name != "poppler" || tools[2].Found || tools[2].Active {
			t.Fatalf("poppler = %+v, want missing", tools[2])
		}
	})

	t.Run("darwin with binaries present", func(t *testing.T) {
		tools := DetectMediaTools("darwin", stubLook("ffmpeg", "ffprobe", "vips", "vipsheader", "pdftoppm", "pdftotext"))
		if !tools[0].Found || tools[0].Active {
			t.Fatalf("darwin ffmpeg = %+v, want found=true active=false", tools[0])
		}
		if !tools[1].Found || tools[1].Active {
			t.Fatalf("darwin libvips = %+v, want found=true active=false", tools[1])
		}
		if !tools[2].Found || !tools[2].Active {
			t.Fatalf("darwin poppler = %+v, want found=true active=true (pdftotext works)", tools[2])
		}
	})

	t.Run("nothing installed", func(t *testing.T) {
		tools := DetectMediaTools("linux", stubLook())
		for _, tool := range tools {
			if tool.Found || tool.Active {
				t.Fatalf("expected %s missing, got %+v", tool.Name, tool)
			}
		}
	})
}

func TestInspectLocalStorageAndOverflowClamp(t *testing.T) {
	t.Parallel()

	cfg, err := config.Resolve(config.Input{
		Env: map[string]string{"OUTPOST_DATA_DIR": "/srv/outpost-data"},
	})
	if err != nil {
		t.Fatalf("resolve config: %v", err)
	}

	got := inspectLocalStorage(cfg, func(path string) (int64, int64, error) {
		if path == filepath.Join("/srv/outpost-data", "storage") {
			return 0, 0, os.ErrNotExist
		}
		if path == "/srv/outpost-data" {
			return 500, 1000, nil
		}
		return 0, 0, errors.New("unexpected path")
	})
	if !got.Available || got.Path != "/srv/outpost-data" || got.FreeBytes != 500 || got.TotalBytes != 1000 {
		t.Fatalf("fallback statfs = %+v", got)
	}

	unavail := inspectLocalStorage(cfg, func(string) (int64, int64, error) {
		return 0, 0, errors.New("permission denied")
	})
	if unavail.Available || unavail.FreeBytes != 0 || unavail.TotalBytes != 0 {
		t.Fatalf("unavailable statfs = %+v", unavail)
	}

	if got := mulClampInt64(math.MaxUint64, 4096); got != math.MaxInt64 {
		t.Fatalf("mulClampInt64 overflow = %d, want MaxInt64", got)
	}
	if got := mulClampInt64(10, 4096); got != 40960 {
		t.Fatalf("mulClampInt64 = %d, want 40960", got)
	}
}

func TestThresholdStatus(t *testing.T) {
	t.Parallel()

	if got := thresholdStatus(100, 0); got != "unlimited" {
		t.Fatalf("unlimited = %q", got)
	}
	if got := thresholdStatus(84, 100); got != "normal" {
		t.Fatalf("84/100 = %q, want normal", got)
	}
	if got := thresholdStatus(85, 100); got != "warning" {
		t.Fatalf("85/100 = %q, want warning", got)
	}
	if got := thresholdStatus(100, 100); got != "exceeded" {
		t.Fatalf("100/100 = %q, want exceeded", got)
	}
}

func TestDetectMediaToolsWithDriveCapabilities(t *testing.T) {
	t.Parallel()

	allPresent := func(name string) (string, error) {
		return "/usr/bin/" + name, nil
	}
	// Simulate binaries installed after startup (Drive startup capabilities are all false).
	caps := &drive.PreviewToolCapabilities{}
	tools := detectMediaToolsWithCaps("linux", allPresent, caps)
	if !tools[0].Found || tools[0].Active || !strings.Contains(tools[0].Detail, "restart") {
		t.Fatalf("ffmpeg installed after startup = %+v, want found=true active=false with restart note", tools[0])
	}
	if !tools[1].Found || tools[1].Active || !strings.Contains(tools[1].Detail, "restart") {
		t.Fatalf("libvips installed after startup = %+v, want found=true active=false with restart note", tools[1])
	}
	// Poppler's pdftotext runs live, so it is active while noting restart for PDF cover thumbnails.
	if !tools[2].Found || !tools[2].Active || !strings.Contains(tools[2].Detail, "restart") {
		t.Fatalf("poppler installed after startup = %+v, want found=true active=true with restart note for covers", tools[2])
	}
}

func TestOverviewReportsUnhealthyWhenDatabaseUnavailable(t *testing.T) {
	t.Parallel()

	svc := NewService(Options{
		Config: func() *config.Config {
			cfg, _ := config.Resolve(config.Input{Env: map[string]string{"OUTPOST_DATA_DIR": t.TempDir()}})
			return cfg
		},
		Store: nil,
	})
	overview, err := svc.Overview(context.Background())
	if err != nil {
		t.Fatalf("Overview returned error when DB unavailable: %v", err)
	}
	if overview.Status != "unhealthy" || overview.DatabaseOK {
		t.Fatalf("status=%q database_ok=%v, want unhealthy / false", overview.Status, overview.DatabaseOK)
	}
}
