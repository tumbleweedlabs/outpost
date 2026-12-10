package seed

import (
	"context"
	"encoding/base64"
	"fmt"
	"math/rand/v2"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/drive"
)

// Minimal valid 1x1 PNG (67 bytes) so image files have real headers without
// bloating disk size during a 5,000-file seed.
var tinyPNGBytes = mustDecodeBase64("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==")

// Minimal valid 1x1 JPEG header + EOI bytes.
var tinyJPEGBytes = []byte{
	0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 'J', 'F', 'I', 'F', 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
	0xff, 0xdb, 0x00, 0x43, 0x00,
	0x08, 0x06, 0x06, 0x07, 0x06, 0x05, 0x08, 0x07, 0x07, 0x07, 0x09, 0x09, 0x08, 0x0a, 0x0c, 0x14,
	0x0d, 0x0c, 0x0b, 0x0b, 0x0c, 0x19, 0x12, 0x13, 0x0f, 0x14, 0x1d, 0x1a, 0x1f, 0x1e, 0x1d, 0x1a,
	0x1c, 0x1c, 0x20, 0x24, 0x2e, 0x27, 0x20, 0x22, 0x2c, 0x23, 0x1c, 0x1c, 0x28, 0x37, 0x29, 0x2c,
	0x30, 0x31, 0x34, 0x34, 0x34, 0x1f, 0x27, 0x39, 0x3d, 0x38, 0x32, 0x3c, 0x2e, 0x33, 0x34, 0x32,
	0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x01, 0x00, 0x01, 0x01, 0x01, 0x11, 0x00,
	0xff, 0xc4, 0x00, 0x14, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
	0x00, 0x00, 0x00, 0x00, 0x00, 0x08,
	0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00, 0x37, 0xff, 0xd9,
}

// Minimal placeholder MP3 (ID3v2 header) and MP4 (ftyp box) bytes.
var (
	tinyMP3Bytes = []byte("ID3\x03\x00\x00\x00\x00\x00\x00\xff\xfb\x90\x00" + strings.Repeat("\x00", 64))
	tinyMP4Bytes = []byte("\x00\x00\x00\x18ftypisom\x00\x00\x02\x00isomiso2mp41" + strings.Repeat("\x00", 64))
	tinyZIPBytes = []byte("PK\x05\x06" + strings.Repeat("\x00", 18))
)

var (
	seedProjects = []string{
		"apollo", "beacon", "cascade", "delta", "evergreen",
		"frontier", "granite", "harbor", "keystone", "lantern",
		"meridian", "northstar", "orchard", "pinnacle", "redwood",
	}
	seedNoteFolders = []string{
		"Projects", "People", "Reference", "Meetings",
		"Architecture", "Journal", "Ideas", "Playbooks", "Archive",
	}
	seedNoteTags = []string{
		"project/apollo", "project/beacon", "project/cascade", "project/harbor",
		"ops/backup", "ops/release", "ops/monitoring", "design/system",
		"engineering/sqlite", "engineering/sync", "finance/budget", "team/standup",
	}
	seedNoteStatuses = []string{"draft", "active", "review", "done", "archived"}
	seedOwners       = []string{"maya", "liam", "elena", "marcus", "sofia", "noah", "hana", "david"}
	seedTopics       = []string{
		"Quarterly Roadmap", "Storage Sync Design", "Release Checklist",
		"Backup Drill Notes", "Search Latency Tuning", "API Versioning Policy",
		"Incident Postmortem", "Onboarding Guide", "Budget Forecast",
		"Architecture Overview", "Security Hardening", "Customer Feedback",
	}
)

func mustDecodeBase64(s string) []byte {
	b, err := base64.StdEncoding.DecodeString(s)
	if err != nil {
		panic(err)
	}
	return b
}

// seedDriveFiles writes count deterministic files across Files/, Photos/,
// Music/, and Videos/ using realistic subdirectories and mixed file formats.
func seedDriveFiles(ctx context.Context, workspaceRoot string, count int, seed int64, now time.Time) error {
	if count <= 0 {
		return nil
	}
	rng := rand.New(rand.NewPCG(uint64(seed)^0x12345678, uint64(seed)^0x87654321))
	createdDirs := make(map[string]struct{}, 64)
	ensureDir := func(dir string) error {
		if _, ok := createdDirs[dir]; ok {
			return nil
		}
		if err := os.MkdirAll(dir, 0o750); err != nil {
			return err
		}
		createdDirs[dir] = struct{}{}
		return nil
	}

	const spanSec = int64(365 * 24 * 3600)
	for i := 1; i <= count; i++ {
		if i%250 == 0 {
			if err := ctx.Err(); err != nil {
				return err
			}
		}

		project := seedProjects[(i-1)%len(seedProjects)]
		topic := seedTopics[(i-1)%len(seedTopics)]
		var relPath string
		var content []byte

		bucket := (i - 1) % 20
		switch {
		case bucket < 6: // 30% searchable text/code/csv/json documents under Files/
			dir := filepath.Join("Files", "Projects", project)
			switch bucket {
			case 0, 1:
				relPath = filepath.Join(dir, fmt.Sprintf("report-%05d.txt", i))
				content = fmt.Appendf(nil,
					"Document ref-file-%05d\nProject: %s\nTopic: %s\n\nSummary notes covering milestone tracking, verification results, and storage benchmarks for %s.\n",
					i, project, topic, project)
			case 2:
				relPath = filepath.Join(dir, fmt.Sprintf("metrics-%05d.csv", i))
				content = fmt.Appendf(nil,
					"id,project,latency_ms,status\nref-file-%05d,%s,%d,ok\nref-file-%05d-b,%s,%d,ok\n",
					i, project, 12+rng.IntN(80), i, project, 15+rng.IntN(90))
			case 3:
				relPath = filepath.Join(dir, fmt.Sprintf("config-%05d.json", i))
				content = fmt.Appendf(nil,
					`{"ref":"ref-file-%05d","project":%q,"topic":%q,"enabled":true,"replicas":%d}`+"\n",
					i, project, topic, 1+rng.IntN(4))
			case 4:
				relPath = filepath.Join(dir, fmt.Sprintf("spec-%05d.md", i))
				content = fmt.Appendf(nil,
					"# %s (%s)\n\nReference file ref-file-%05d describing %s requirements and verification criteria.\n",
					topic, project, i, topic)
			default:
				relPath = filepath.Join(dir, fmt.Sprintf("service-%05d.yaml", i))
				content = fmt.Appendf(nil,
					"ref: ref-file-%05d\nproject: %s\nowner: %s\nstatus: active\n",
					i, project, seedOwners[(i-1)%len(seedOwners)])
			}
		case bucket < 14: // 40% photos under Photos/<year>/<month>/
			year := 2024 + (i % 2)
			month := 1 + ((i / 2) % 12)
			dir := filepath.Join("Photos", fmt.Sprintf("%d", year), fmt.Sprintf("%02d", month))
			if bucket%2 == 0 {
				relPath = filepath.Join(dir, fmt.Sprintf("IMG_%05d.jpg", i))
				content = tinyJPEGBytes
			} else {
				relPath = filepath.Join(dir, fmt.Sprintf("shot-%05d.png", i))
				content = tinyPNGBytes
			}
		case bucket < 17: // 15% audio under Music/Album-XX/
			album := 1 + ((i - 1) % 8)
			dir := filepath.Join("Music", fmt.Sprintf("Album-%02d", album))
			relPath = filepath.Join(dir, fmt.Sprintf("track-%05d.mp3", i))
			content = tinyMP3Bytes
		case bucket < 19: // 10% videos under Videos/<year>/
			year := 2024 + (i % 2)
			dir := filepath.Join("Videos", fmt.Sprintf("%d", year))
			relPath = filepath.Join(dir, fmt.Sprintf("clip-%05d.mp4", i))
			content = tinyMP4Bytes
		default: // 5% archives under Files/Archives/<year>/
			year := 2023 + (i % 3)
			dir := filepath.Join("Files", "Archives", fmt.Sprintf("%d", year))
			relPath = filepath.Join(dir, fmt.Sprintf("archive-%05d.zip", i))
			content = tinyZIPBytes
		}

		fullPath := filepath.Join(workspaceRoot, relPath)
		if err := ensureDir(filepath.Dir(fullPath)); err != nil {
			return err
		}
		if err := os.WriteFile(fullPath, content, 0o640); err != nil {
			return err
		}
		mtime := now.Add(-time.Duration(rng.Int64N(spanSec)) * time.Second)
		_ = os.Chtimes(fullPath, mtime, mtime)
	}
	return nil
}

// seedNotes writes count Obsidian-compatible Markdown notes with YAML
// frontmatter, tags, aliases, properties, headings, and [[wikilinks]] under
// Notes/.
func seedNotes(ctx context.Context, workspaceRoot string, count int, seed int64, now time.Time) error {
	if count <= 0 {
		return nil
	}
	rng := rand.New(rand.NewPCG(uint64(seed)^0x2468ace0, uint64(seed)^0x13579bdf))
	for _, folder := range seedNoteFolders {
		if err := os.MkdirAll(filepath.Join(workspaceRoot, "Notes", folder), 0o750); err != nil {
			return err
		}
	}

	const spanSec = int64(365 * 24 * 3600)
	var sb strings.Builder
	sb.Grow(1024)

	for i := 1; i <= count; i++ {
		if i%200 == 0 {
			if err := ctx.Err(); err != nil {
				return err
			}
		}

		folder := seedNoteFolders[(i-1)%len(seedNoteFolders)]
		project := seedProjects[(i-1)%len(seedProjects)]
		topic := seedTopics[(i-1)%len(seedTopics)]
		tag1 := seedNoteTags[(i-1)%len(seedNoteTags)]
		tag2 := seedNoteTags[(i+3)%len(seedNoteTags)]
		status := seedNoteStatuses[(i-1)%len(seedNoteStatuses)]
		owner := seedOwners[(i-1)%len(seedOwners)]

		created := now.Add(-time.Duration(rng.Int64N(spanSec)) * time.Second)
		noteSlug := fmt.Sprintf("note-%04d-%s", i, project)
		title := fmt.Sprintf("%s — %s (%04d)", topic, strings.ToUpper(project[:1])+project[1:], i)

		// Link to neighboring notes so note_links and backlinks are populated.
		linkTarget := ""
		if i > 1 {
			prev := i - 1
			linkTarget = fmt.Sprintf("note-%04d-%s", prev, seedProjects[(prev-1)%len(seedProjects)])
		} else if count > 1 {
			linkTarget = fmt.Sprintf("note-%04d-%s", 2, seedProjects[1%len(seedProjects)])
		}

		sb.Reset()
		fmt.Fprintf(&sb, "---\n")
		fmt.Fprintf(&sb, "title: %q\n", title)
		fmt.Fprintf(&sb, "aliases:\n  - ref-note-%04d\n", i)
		fmt.Fprintf(&sb, "tags:\n  - %s\n  - %s\n", tag1, tag2)
		fmt.Fprintf(&sb, "status: %s\n", status)
		fmt.Fprintf(&sb, "owner: %s\n", owner)
		fmt.Fprintf(&sb, "project: %s\n", project)
		fmt.Fprintf(&sb, "created: %s\n", created.Format(time.DateOnly))
		fmt.Fprintf(&sb, "---\n\n")
		fmt.Fprintf(&sb, "# %s\n\n", title)
		fmt.Fprintf(&sb, "## Overview\n\n")
		fmt.Fprintf(&sb, "Working note ref-note-%04d for project %s covering %s. Inline tag #%s.\n\n", i, project, topic, tag1)
		if linkTarget != "" {
			fmt.Fprintf(&sb, "Related context: [[%s]].\n\n", linkTarget)
		}
		fmt.Fprintf(&sb, "## Action Items\n\n")
		fmt.Fprintf(&sb, "- [ ] Verify storage sync and search indexing for %s\n", project)
		fmt.Fprintf(&sb, "- [x] Capture baseline benchmark numbers for %s\n", topic)

		fullPath := filepath.Join(workspaceRoot, "Notes", folder, noteSlug+".md")
		if err := os.WriteFile(fullPath, []byte(sb.String()), 0o640); err != nil {
			return err
		}
		_ = os.Chtimes(fullPath, created, created)
	}
	return nil
}

const maxSeedPinnedNotes = 3

// seedNotePins pins up to maxSeedPinnedNotes deterministic seeded notes so the
// Pinned Notes view is immediately populated in dev and demo Workspaces.
func seedNotePins(ctx context.Context, driveSvc *drive.Service, workspaceID string, count int) error {
	pinTarget := min(count, maxSeedPinnedNotes)
	if pinTarget <= 0 {
		return nil
	}
	listed, err := driveSvc.ListNotes(ctx, workspaceID, drive.NoteListOptions{
		Sort:  "name",
		Limit: pinTarget,
	})
	if err != nil {
		return err
	}
	allowAll := func(context.Context, *sqlcgen.Queries) error { return nil }
	for _, note := range listed.Items {
		if err := driveSvc.SetNotePinned(ctx, workspaceID, note.ID, true, allowAll); err != nil {
			return err
		}
	}
	return nil
}
