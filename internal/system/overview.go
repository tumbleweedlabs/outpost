package system

import (
	"cmp"
	"context"
	"database/sql"
	"errors"
	"io/fs"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"time"

	"golang.org/x/sys/unix"

	"github.com/tumbleweedlabs/outpost/internal/backup"
	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/version"
)

// Overview is the live Admin System overview snapshot returned by
// GET /api/v1/admin/system/overview. Every field carries Instance-level health
// or aggregate totals only and never exposes private Workspace file names, mail
// subjects, addresses, or note titles.
type Overview struct {
	Status          string                 `json:"status" enum:"healthy,degraded,unhealthy" doc:"Overall Instance health status."`
	DatabaseOK      bool                   `json:"database_ok" doc:"True when SQLite reader and writer pools respond to ping."`
	Version         string                 `json:"version" doc:"Running Outpost server version."`
	StartedAt       time.Time              `json:"started_at" doc:"Timestamp when the Instance started (UTC RFC 3339)."`
	UptimeSeconds   int64                  `json:"uptime_seconds" minimum:"0" doc:"Elapsed uptime in whole seconds since Instance startup."`
	Goroutines      int                    `json:"goroutines" minimum:"0" doc:"Current number of live Go goroutines."`
	HeapAllocBytes  int64                  `json:"heap_alloc_bytes" minimum:"0" doc:"Current allocated Go heap memory in bytes."`
	DatabaseBytes   int64                  `json:"database_bytes" minimum:"0" doc:"Total on-disk size in bytes of the SQLite database including WAL and SHM files."`
	BackupsBytes    int64                  `json:"backups_bytes" minimum:"0" doc:"Total on-disk size in bytes of files inside the configured backups directory (0 when absent)."`
	LocalStorage    LocalStorageSpace      `json:"local_storage" doc:"Free and total space on the local filesystem holding Instance storage."`
	MediaTools      []MediaToolStatus      `json:"media_tools" nullable:"false" doc:"Detection status of optional external media CLI tools (ffmpeg, libvips, poppler)."`
	StorageBackends     []StorageBackendStatus `json:"storage_backends" nullable:"false" doc:"Live reachability status for every configured Storage Backend."`
	UserStorage         []UserStorageSummary   `json:"user_storage" nullable:"false" doc:"Per-User indexed storage totals broken down by standard category (totals only, never file or custom folder names)."`
	LastScheduledBackup *ScheduledBackupStatus `json:"last_scheduled_backup,omitempty" doc:"Most recently recorded scheduled backup run when scheduled backups are enabled, omitted when scheduled backups are disabled or none has run yet."`
}

// ScheduledBackupStatus summarizes the most recent scheduled backup run for
// the Admin System overview.
type ScheduledBackupStatus struct {
	Status     string    `json:"status" enum:"succeeded,failed" doc:"Outcome of the most recent scheduled backup run."`
	StartedAt  time.Time `json:"started_at" doc:"Timestamp when the run started (UTC RFC 3339)."`
	FinishedAt time.Time `json:"finished_at" doc:"Timestamp when the run finished (UTC RFC 3339)."`
	Error      string    `json:"error,omitempty" doc:"Sanitized single-line failure summary when status is failed."`
}

// LocalStorageSpace reports available and total bytes on the local filesystem.
type LocalStorageSpace struct {
	Path       string `json:"path" doc:"Local directory path inspected for filesystem space."`
	Available  bool   `json:"available" doc:"True when filesystem space statistics could be read."`
	FreeBytes  int64  `json:"free_bytes" minimum:"0" doc:"Bytes available to the Outpost process on the local filesystem."`
	TotalBytes int64  `json:"total_bytes" minimum:"0" doc:"Total capacity in bytes of the local filesystem."`
}

// MediaToolStatus reports whether one optional external media CLI tool was found.
type MediaToolStatus struct {
	Name   string `json:"name" enum:"ffmpeg,libvips,poppler" doc:"Optional media tool name."`
	Found  bool   `json:"found" doc:"True when the required CLI binaries were found on PATH."`
	Active bool   `json:"active" doc:"True when Outpost can run this tool on the current platform."`
	Detail string `json:"detail" doc:"Plain-language summary of what is enabled or unavailable."`
}

// StorageBackendStatus reports live reachability for one configured Storage Backend.
type StorageBackendStatus struct {
	ID        string `json:"id" doc:"Stable backend identifier (e.g. default, local:<slug>, s3:<slug>)."`
	Name      string `json:"name" doc:"Human-readable backend label."`
	Kind      string `json:"kind" enum:"local,s3" doc:"Storage Backend driver kind."`
	Scope     string `json:"scope" enum:"default,workspace" doc:"Whether this is the Instance default or a per-Workspace override."`
	Target    string `json:"target" doc:"Local directory path or S3 endpoint/bucket location (never credentials)."`
	Reachable bool   `json:"reachable" doc:"True when the live reachability check succeeded."`
	Writable  bool   `json:"writable" doc:"True when the backend appears writable."`
	LatencyMs int64  `json:"latency_ms" minimum:"0" doc:"Elapsed duration of the reachability check in milliseconds."`
	Detail    string `json:"detail" doc:"Plain-language status or redacted failure summary."`
}

// UserStorageSummary reports one User's indexed storage totals by standard category.
type UserStorageSummary struct {
	UserID         string `json:"user_id" doc:"Type-prefixed User identifier."`
	DisplayName    string `json:"display_name" doc:"User display name."`
	Username       string `json:"username" doc:"User login handle."`
	TotalBytes     int64  `json:"total_bytes" minimum:"0" doc:"Total indexed bytes across all categories."`
	FilesBytes     int64  `json:"files_bytes" minimum:"0" doc:"Bytes under Files."`
	PhotosBytes    int64  `json:"photos_bytes" minimum:"0" doc:"Bytes under Photos."`
	MusicBytes     int64  `json:"music_bytes" minimum:"0" doc:"Bytes under Music."`
	VideosBytes    int64  `json:"videos_bytes" minimum:"0" doc:"Bytes under Videos."`
	NotesBytes     int64  `json:"notes_bytes" minimum:"0" doc:"Bytes under Notes."`
	OtherBytes     int64  `json:"other_bytes" minimum:"0" doc:"Bytes at the Workspace root and in any other folders (aggregated without folder names)."`
	TrashBytes     int64  `json:"trash_bytes" minimum:"0" doc:"Bytes in Trash."`
	ThresholdBytes int64  `json:"threshold_bytes" minimum:"0" doc:"Effective soft storage threshold in bytes (0 means unlimited)."`
	Status         string `json:"status" enum:"unlimited,normal,warning,exceeded" doc:"Soft threshold state for this User."`
}

// LookPathFunc resolves an executable name on PATH.
type LookPathFunc func(file string) (string, error)

// StatFSFunc reads free and total bytes for the filesystem containing path.
type StatFSFunc func(path string) (freeBytes, totalBytes int64, err error)

// Options supplies dependencies to the System overview Service.
type Options struct {
	Config     func() *config.Config
	Store      *db.Store
	Drive      *drive.Service
	Clock      clock.Clock
	StartedAt  time.Time
	IsReady    func(context.Context) bool
	BackupsDir string
	LookPath   LookPathFunc
	GOOS       string
	StatFS     StatFSFunc
	Version    string
}

// Service gathers live Instance overview telemetry for the Admin System screen.
type Service struct {
	cfgFn     func() *config.Config
	store     *db.Store
	drive     *drive.Service
	clock     clock.Clock
	startedAt time.Time
	isReady   func(context.Context) bool

	mu               sync.RWMutex
	backupsDir       string
	lookPath         LookPathFunc
	lookPathOverride bool
	goos             string
	statFS           StatFSFunc
	version          string
	sampler          *Sampler
}

// NewService constructs a System overview Service.
func NewService(opts Options) *Service {
	clk := opts.Clock
	if clk == nil {
		clk = clock.RealClock{}
	}
	startedAt := opts.StartedAt
	if startedAt.IsZero() {
		startedAt = clk.Now()
	}
	lookPathOverride := opts.LookPath != nil
	lookPath := opts.LookPath
	if lookPath == nil {
		lookPath = exec.LookPath
	}
	goos := opts.GOOS
	if goos == "" {
		goos = runtime.GOOS
	}
	statFS := opts.StatFS
	if statFS == nil {
		statFS = defaultStatFS
	}
	return &Service{
		cfgFn:            opts.Config,
		store:            opts.Store,
		drive:            opts.Drive,
		clock:            clk,
		startedAt:        startedAt.UTC(),
		isReady:          opts.IsReady,
		backupsDir:       opts.BackupsDir,
		lookPath:         lookPath,
		lookPathOverride: lookPathOverride,
		goos:             goos,
		statFS:           statFS,
		version:          opts.Version,
	}
}

// SetLookPath overrides PATH binary resolution (primarily for tests).
func (s *Service) SetLookPath(fn LookPathFunc) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if fn == nil {
		s.lookPath = exec.LookPath
		s.lookPathOverride = false
		return
	}
	s.lookPath = fn
	s.lookPathOverride = true
}

// SetGOOS overrides the platform name used for media tool capability checks (primarily for tests).
func (s *Service) SetGOOS(goos string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if goos == "" {
		goos = runtime.GOOS
	}
	s.goos = goos
}

// SetStatFS overrides local filesystem space inspection (primarily for tests).
func (s *Service) SetStatFS(fn StatFSFunc) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if fn == nil {
		fn = defaultStatFS
	}
	s.statFS = fn
}

// SetBackupsDir overrides the backups folder path inspected for backup-folder size.
func (s *Service) SetBackupsDir(dir string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.backupsDir = dir
}

// SetSampler attaches the Instance's in-memory monitoring Sampler to this Service.
func (s *Service) SetSampler(sampler *Sampler) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.sampler = sampler
}

// Sampler returns the Instance's in-memory monitoring Sampler, or nil if unset.
func (s *Service) Sampler() *Sampler {
	s.mu.RLock()
	defer s.mu.RUnlock()
	return s.sampler
}

// DiskStats reads database size, backup-folder size, and local filesystem free
// space using this Service's configured paths and StatFS reader. Shared by
// Overview and Sampler so size and free-space logic lives in one place.
func (s *Service) DiskStats() DiskStats {
	var cfg *config.Config
	if s.cfgFn != nil {
		cfg = s.cfgFn()
	}
	s.mu.RLock()
	statFS := s.statFS
	backupsDir := s.backupsDir
	s.mu.RUnlock()

	var dbBytes int64
	if s.store != nil {
		dbBytes = DatabaseSizeBytes(s.store.DBPath())
	}
	if backupsDir == "" && cfg != nil && cfg.DataDir != "" {
		backupsDir = filepath.Join(cfg.DataDir, "backups")
	}
	return DiskStats{
		DatabaseBytes: dbBytes,
		BackupsBytes:  DirectorySizeBytes(backupsDir),
		LocalStorage:  inspectLocalStorage(cfg, statFS),
	}
}

// Overview gathers a live snapshot of Instance health, version, uptime, disk
// sizes, optional media tools, Storage Backend reachability, and per-User
// storage totals by category.
func (s *Service) Overview(ctx context.Context) (Overview, error) {
	var cfg *config.Config
	if s.cfgFn != nil {
		cfg = s.cfgFn()
	}

	s.mu.RLock()
	lookPath := s.lookPath
	lookPathOverride := s.lookPathOverride
	goos := s.goos
	ver := s.version
	s.mu.RUnlock()

	if ver == "" {
		ver = version.ServerVersion
	}

	now := s.clock.Now().UTC()
	uptime := now.Sub(s.startedAt)
	if uptime < 0 {
		uptime = 0
	}

	var mem runtime.MemStats
	runtime.ReadMemStats(&mem)

	databaseOK := s.store != nil && s.store.Ping(ctx) == nil
	ready := databaseOK && (s.isReady == nil || s.isReady(ctx))

	disk := s.DiskStats()
	dbBytes := disk.DatabaseBytes
	backupsBytes := disk.BackupsBytes
	localSpace := disk.LocalStorage

	var driveCaps *drive.PreviewToolCapabilities
	if s.drive != nil && !lookPathOverride {
		caps := s.drive.PreviewToolCapabilities()
		driveCaps = &caps
	}
	mediaTools := detectMediaToolsWithCaps(goos, lookPath, driveCaps)

	backends := make([]StorageBackendStatus, 0)
	if s.drive != nil {
		probes, err := s.drive.CheckStorageBackends(ctx, cfg)
		if err != nil {
			return Overview{}, err
		}
		backends = make([]StorageBackendStatus, 0, len(probes))
		for _, p := range probes {
			backends = append(backends, StorageBackendStatus{
				ID:        p.ID,
				Name:      p.Name,
				Kind:      p.Kind,
				Scope:     p.Scope,
				Target:    p.Target,
				Reachable: p.Reachable,
				Writable:  p.Writable,
				LatencyMs: p.LatencyMs,
				Detail:    p.Detail,
			})
		}
	}

	userStorage := make([]UserStorageSummary, 0)
	var lastScheduledBackup *ScheduledBackupStatus
	if s.store != nil && databaseOK {
		rows, err := listUserStorage(ctx, s.store, cfg)
		if err != nil {
			return Overview{}, err
		}
		userStorage = rows

		if cfg == nil || cfg.Backup.ScheduleEnabled {
			lastRun, found, err := backup.LastScheduledRun(ctx, s.store)
			if err != nil {
				return Overview{}, err
			}
			if found {
				lastScheduledBackup = &ScheduledBackupStatus{
					Status:     string(lastRun.Status),
					StartedAt:  lastRun.StartedAt,
					FinishedAt: lastRun.FinishedAt,
					Error:      lastRun.Error,
				}
			}
		}
	}

	allBackendsReachable := true
	for _, b := range backends {
		if !b.Reachable {
			allBackendsReachable = false
			break
		}
	}

	status := "healthy"
	switch {
	case !databaseOK:
		status = "unhealthy"
	case !ready || !allBackendsReachable:
		status = "degraded"
	}

	heapAlloc := int64(min(mem.HeapAlloc, uint64(math.MaxInt64)))

	return Overview{
		Status:          status,
		DatabaseOK:      databaseOK,
		Version:         ver,
		StartedAt:       s.startedAt,
		UptimeSeconds:   int64(uptime / time.Second),
		Goroutines:      runtime.NumGoroutine(),
		HeapAllocBytes:  heapAlloc,
		DatabaseBytes:   dbBytes,
		BackupsBytes:    backupsBytes,
		LocalStorage:    localSpace,
		MediaTools:      mediaTools,
		StorageBackends:     backends,
		UserStorage:         userStorage,
		LastScheduledBackup: lastScheduledBackup,
	}, nil
}

// DatabaseSizeBytes returns the total on-disk bytes occupied by dbPath and its
// SQLite WAL/SHM sidecar files. Missing files contribute zero.
func DatabaseSizeBytes(dbPath string) int64 {
	if strings.TrimSpace(dbPath) == "" {
		return 0
	}
	var total int64
	for _, p := range []string{dbPath, dbPath + "-wal", dbPath + "-shm"} {
		info, err := os.Stat(p)
		if err == nil && info.Mode().IsRegular() && info.Size() > 0 {
			total += info.Size()
		}
	}
	return total
}

// DirectorySizeBytes sums the sizes of all regular files beneath dir.
// A missing directory returns 0. Symlinks are never followed.
func DirectorySizeBytes(dir string) int64 {
	if strings.TrimSpace(dir) == "" {
		return 0
	}
	info, err := os.Lstat(dir)
	if err != nil || !info.IsDir() {
		return 0
	}
	var total int64
	_ = filepath.WalkDir(dir, func(_ string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			// Ignore transient missing entries during concurrent rotation/pruning.
			return nil
		}
		if d.Type()&fs.ModeSymlink != 0 {
			return nil
		}
		if !d.Type().IsRegular() {
			return nil
		}
		fi, err := d.Info()
		if err == nil && fi.Size() > 0 {
			total += fi.Size()
		}
		return nil
	})
	return total
}

func inspectLocalStorage(cfg *config.Config, statFS StatFSFunc) LocalStorageSpace {
	var primary, fallback string
	if cfg != nil {
		if cfg.StorageBackend == drive.StorageBackendLocal || cfg.StorageBackend == "" {
			primary = cfg.LocalStorageRoot()
			fallback = cfg.DataDir
		} else {
			primary = cfg.DataDir
		}
	}
	if primary == "" {
		return LocalStorageSpace{}
	}
	free, total, err := statFS(primary)
	if err != nil && fallback != "" && fallback != primary && errors.Is(err, os.ErrNotExist) {
		free, total, err = statFS(fallback)
		if err == nil {
			primary = fallback
		}
	}
	if err != nil {
		return LocalStorageSpace{
			Path:      primary,
			Available: false,
		}
	}
	return LocalStorageSpace{
		Path:       primary,
		Available:  true,
		FreeBytes:  max(int64(0), free),
		TotalBytes: max(int64(0), total),
	}
}

func defaultStatFS(path string) (freeBytes, totalBytes int64, err error) {
	var st unix.Statfs_t
	if err := unix.Statfs(path, &st); err != nil {
		return 0, 0, err
	}
	bsize := int64(st.Bsize)
	if bsize <= 0 {
		return 0, 0, errors.New("invalid filesystem block size")
	}
	free := mulClampInt64(uint64(st.Bavail), uint64(bsize))
	total := mulClampInt64(uint64(st.Blocks), uint64(bsize))
	return free, total, nil
}

func mulClampInt64(blocks, bsize uint64) int64 {
	if blocks == 0 || bsize == 0 {
		return 0
	}
	if blocks > math.MaxInt64/bsize {
		return math.MaxInt64
	}
	return int64(blocks * bsize)
}

// DetectMediaTools checks for the optional external media CLI tools (ffmpeg,
// libvips, poppler) on PATH and reports whether Outpost can run them on goos.
func DetectMediaTools(goos string, lookPath LookPathFunc) []MediaToolStatus {
	return detectMediaToolsWithCaps(goos, lookPath, nil)
}

func detectMediaToolsWithCaps(goos string, lookPath LookPathFunc, caps *drive.PreviewToolCapabilities) []MediaToolStatus {
	if lookPath == nil {
		lookPath = exec.LookPath
	}
	has := func(name string) bool {
		p, err := lookPath(name)
		return err == nil && strings.TrimSpace(p) != ""
	}
	isolatedSupported := goos == "linux" && has("prlimit")

	hasFFmpeg := has("ffmpeg")
	hasFFprobe := has("ffprobe")
	ffmpegActive := hasFFmpeg && isolatedSupported
	ffprobeActive := hasFFprobe && isolatedSupported
	if caps != nil {
		ffmpegActive = hasFFmpeg && caps.VideoPoster
		ffprobeActive = hasFFprobe && caps.VideoMetadata
	}
	ffmpeg := MediaToolStatus{Name: "ffmpeg"}
	switch {
	case !hasFFmpeg:
		ffmpeg.Detail = "Not found on PATH — video poster frames and metadata unavailable"
	case ffmpegActive && ffprobeActive:
		ffmpeg.Found = true
		ffmpeg.Active = true
		ffmpeg.Detail = "Video poster frames and metadata active"
	case ffmpegActive:
		ffmpeg.Found = true
		ffmpeg.Active = true
		ffmpeg.Detail = "Video poster frames active (ffprobe missing — video metadata unavailable)"
	case isolatedSupported && caps != nil:
		ffmpeg.Found = true
		ffmpeg.Active = false
		ffmpeg.Detail = "Found on PATH — restart Outpost to enable video previews"
	default:
		ffmpeg.Found = true
		ffmpeg.Active = false
		ffmpeg.Detail = "Found on PATH — isolated video previews require Linux with prlimit"
	}

	hasVips := has("vips")
	hasVipsHeader := has("vipsheader")
	vipsActive := hasVips && hasVipsHeader && isolatedSupported
	if caps != nil {
		vipsActive = hasVips && hasVipsHeader && caps.HEICTIFF
	}
	libvips := MediaToolStatus{Name: "libvips"}
	switch {
	case !hasVips && !hasVipsHeader:
		libvips.Detail = "Not found on PATH — HEIC and TIFF thumbnails unavailable"
	case !hasVips:
		libvips.Detail = "vips not found on PATH — HEIC and TIFF thumbnails unavailable"
	case !hasVipsHeader:
		libvips.Detail = "vipsheader not found on PATH — HEIC and TIFF thumbnails unavailable"
	case vipsActive:
		libvips.Found = true
		libvips.Active = true
		libvips.Detail = "HEIC and TIFF thumbnails active"
	case isolatedSupported && caps != nil:
		libvips.Found = true
		libvips.Active = false
		libvips.Detail = "Found on PATH — restart Outpost to enable HEIC and TIFF thumbnails"
	default:
		libvips.Found = true
		libvips.Active = false
		libvips.Detail = "Found on PATH — isolated image previews require Linux with prlimit"
	}

	hasPDFToPPM := has("pdftoppm")
	hasPDFToText := has("pdftotext")
	pdfCoverActive := hasPDFToPPM && isolatedSupported
	if caps != nil {
		pdfCoverActive = hasPDFToPPM && caps.PDFCover
	}
	poppler := MediaToolStatus{Name: "poppler"}
	switch {
	case !hasPDFToPPM && !hasPDFToText:
		poppler.Detail = "Not found on PATH — PDF cover thumbnails and PDF text search unavailable"
	case pdfCoverActive && hasPDFToText:
		poppler.Found = true
		poppler.Active = true
		poppler.Detail = "PDF cover thumbnails and text search active"
	case hasPDFToPPM && hasPDFToText && isolatedSupported && caps != nil:
		poppler.Found = true
		poppler.Active = true
		poppler.Detail = "PDF text search active (restart Outpost to enable PDF cover thumbnails)"
	case hasPDFToPPM && hasPDFToText:
		poppler.Found = true
		poppler.Active = true
		poppler.Detail = "PDF text search active (cover thumbnails require Linux with prlimit)"
	case hasPDFToText:
		poppler.Found = true
		poppler.Active = true
		poppler.Detail = "PDF text search active (pdftoppm missing — PDF cover thumbnails unavailable)"
	case pdfCoverActive:
		poppler.Found = true
		poppler.Active = true
		poppler.Detail = "PDF cover thumbnails active (pdftotext missing — PDF text search unavailable)"
	case isolatedSupported && caps != nil:
		poppler.Found = true
		poppler.Active = false
		poppler.Detail = "Found on PATH — restart Outpost to enable PDF cover thumbnails (pdftotext missing)"
	default:
		poppler.Found = true
		poppler.Active = false
		poppler.Detail = "Found on PATH — PDF cover thumbnails require Linux with prlimit (pdftotext missing)"
	}

	return []MediaToolStatus{ffmpeg, libvips, poppler}
}

func listUserStorage(ctx context.Context, store *db.Store, cfg *config.Config) ([]UserStorageSummary, error) {
	const query = `
		SELECT u.id, u.username, u.display_name, u.storage_slug,
		       w.storage_threshold_bytes,
		       CAST(COALESCE(s.folder, '') AS TEXT) AS folder,
		       CAST(COALESCE(s.bytes, 0) AS INTEGER) AS bytes
		FROM workspaces AS w
		JOIN users AS u ON u.id = w.user_id
		LEFT JOIN indexed_storage_usage AS s ON s.workspace_id = w.id
		ORDER BY u.id, folder
	`
	rows, err := store.Reader().QueryContext(ctx, query)
	if err != nil {
		return nil, err
	}
	defer rows.Close()

	byUser := make(map[string]*UserStorageSummary)
	order := make([]string, 0)

	for rows.Next() {
		var (
			userID      string
			username    string
			displayName string
			slug        string
			override    sql.NullInt64
			folder      string
			sizeBytes   int64
		)
		if err := rows.Scan(&userID, &username, &displayName, &slug, &override, &folder, &sizeBytes); err != nil {
			return nil, err
		}
		summary, exists := byUser[userID]
		if !exists {
			threshold := resolveUserThreshold(cfg, slug, override)
			summary = &UserStorageSummary{
				UserID:         userID,
				DisplayName:    displayName,
				Username:       username,
				ThresholdBytes: threshold,
			}
			byUser[userID] = summary
			order = append(order, userID)
		}
		if sizeBytes < 0 {
			sizeBytes = 0
		}
		summary.TotalBytes += sizeBytes
		switch folder {
		case "Files":
			summary.FilesBytes += sizeBytes
		case "Photos":
			summary.PhotosBytes += sizeBytes
		case "Music":
			summary.MusicBytes += sizeBytes
		case "Videos":
			summary.VideosBytes += sizeBytes
		case "Notes":
			summary.NotesBytes += sizeBytes
		case ".trash":
			summary.TrashBytes += sizeBytes
		default:
			// Workspace root ("") and any custom top-level folders aggregate
			// into OtherBytes so custom folder names never appear in Admin APIs.
			summary.OtherBytes += sizeBytes
		}
	}
	if err := rows.Err(); err != nil {
		return nil, err
	}

	out := make([]UserStorageSummary, 0, len(order))
	for _, userID := range order {
		s := byUser[userID]
		s.Status = thresholdStatus(s.TotalBytes, s.ThresholdBytes)
		out = append(out, *s)
	}

	slices.SortFunc(out, func(a, b UserStorageSummary) int {
		if c := cmp.Compare(b.TotalBytes, a.TotalBytes); c != 0 {
			return c
		}
		if c := cmp.Compare(strings.ToLower(a.DisplayName), strings.ToLower(b.DisplayName)); c != 0 {
			return c
		}
		if c := cmp.Compare(strings.ToLower(a.Username), strings.ToLower(b.Username)); c != 0 {
			return c
		}
		return cmp.Compare(a.UserID, b.UserID)
	})
	return out, nil
}

func resolveUserThreshold(cfg *config.Config, slug string, override sql.NullInt64) int64 {
	if cfg != nil {
		if managed, ok := cfg.WorkspaceStorageThreshold(slug); ok {
			return managed.Bytes
		}
	}
	if override.Valid {
		return override.Int64
	}
	if cfg != nil {
		return cfg.StorageThresholdBytes
	}
	return 0
}

func thresholdStatus(total, threshold int64) string {
	switch {
	case threshold == 0:
		return "unlimited"
	case total >= threshold:
		return "exceeded"
	case total >= (threshold*85+99)/100:
		return "warning"
	default:
		return "normal"
	}
}
