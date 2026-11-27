package drive

import (
	"bytes"
	"context"
	"errors"
	"io"
	"os"
	"path"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
)

const (
	MaxNoteBytes          = 10 << 20
	maxAutoNumberAttempts = 10000
)

var (
	ErrNoteTooLarge = errors.New("drive: Markdown file exceeds editable size limit")
	ErrNotMarkdown  = errors.New("drive: item is not a Markdown file")
	ErrInvalidUTF8  = errors.New("drive: Markdown file is not valid UTF-8")
	ErrNoNoteFolder = errors.New("drive: no registered Note Folder")
)

type NoteFolder struct {
	ID   string `json:"id" doc:"Stable type-prefixed Drive folder ID."`
	Name string `json:"name"`
	Path string `json:"path" doc:"Workspace-relative folder path."`
}

type NoteFolderList struct {
	Items []NoteFolder `json:"items"`
}

type NoteSummary struct {
	ID           string    `json:"id" doc:"Shared Drive/Notes item ID."`
	ParentID     string    `json:"parent_id,omitempty" doc:"Immediate parent folder ID."`
	NoteFolderID string    `json:"note_folder_id,omitempty" doc:"Owning registered Note Folder ID, if inside one."`
	Name         string    `json:"name" doc:"Filename including the .md extension."`
	Title        string    `json:"title" doc:"Display title without the .md extension."`
	Path         string    `json:"path" doc:"Workspace-relative item path."`
	RelPath      string    `json:"rel_path,omitempty" doc:"Path relative to the owning Note Folder."`
	SizeBytes    int64     `json:"size_bytes"`
	ModifiedAt   time.Time `json:"modified_at"`
}

type NoteList struct {
	pagination.Page[NoteSummary]
}

type NoteDocument struct {
	NoteSummary
	ETag         string `json:"etag" doc:"Current strong ETag from live storage."`
	InNoteFolder bool   `json:"in_note_folder" doc:"True when the Markdown file belongs to a registered Note Folder."`
	Content      string `json:"content" doc:"Exact UTF-8 Markdown document bytes."`
}

type NoteSaveResult struct {
	NoteSummary
	ETag         string `json:"etag" doc:"Updated strong ETag from live storage."`
	InNoteFolder bool   `json:"in_note_folder" doc:"True when the Markdown file belongs to a registered Note Folder."`
}

type NoteCreateOptions struct {
	AutoNumber bool
	Before     func(context.Context, *sqlcgen.Queries) (*NoteDocument, error)
	Remember   func(context.Context, *sqlcgen.Queries, NoteDocument) error
}

// IsMarkdownName reports whether a filename represents a Markdown note.
func IsMarkdownName(name string) bool {
	return len(name) > 3 && strings.EqualFold(path.Ext(name), ".md")
}

func noteTitle(name string) string {
	if IsMarkdownName(name) {
		return name[:len(name)-3]
	}
	return name
}

func owningNoteFolder(relPath string, folders []sqlcgen.DriveItem) (sqlcgen.DriveItem, bool) {
	for _, folder := range folders {
		if strings.HasPrefix(relPath, folder.RelPath+"/") {
			return folder, true
		}
	}
	return sqlcgen.DriveItem{}, false
}

func isWithinNoteFolder(folderPath string, folders []sqlcgen.DriveItem) (sqlcgen.DriveItem, bool) {
	for _, folder := range folders {
		if folderPath == folder.RelPath || strings.HasPrefix(folderPath, folder.RelPath+"/") {
			return folder, true
		}
	}
	return sqlcgen.DriveItem{}, false
}

func noteSummaryView(row sqlcgen.DriveItem, folders []sqlcgen.DriveItem) (NoteSummary, bool) {
	summary := NoteSummary{
		ID:         row.ID,
		ParentID:   row.ParentID,
		Name:       row.Name,
		Title:      noteTitle(row.Name),
		Path:       row.RelPath,
		SizeBytes:  row.SizeBytes,
		ModifiedAt: time.Unix(0, row.ModifiedNs).UTC(),
	}
	owner, inFolder := owningNoteFolder(row.RelPath, folders)
	if inFolder {
		summary.NoteFolderID = owner.ID
		summary.RelPath = strings.TrimPrefix(row.RelPath, owner.RelPath+"/")
	}
	return summary, inFolder
}

func noteSummaryFromItem(item Item, folders []sqlcgen.DriveItem) (NoteSummary, bool) {
	var modified time.Time
	if item.ModifiedAt != nil {
		modified = *item.ModifiedAt
	}
	summary := NoteSummary{
		ID:         item.ID,
		ParentID:   item.ParentID,
		Name:       item.Name,
		Title:      noteTitle(item.Name),
		Path:       item.Path,
		SizeBytes:  item.SizeBytes,
		ModifiedAt: modified,
	}
	owner, inFolder := owningNoteFolder(item.Path, folders)
	if inFolder {
		summary.NoteFolderID = owner.ID
		summary.RelPath = strings.TrimPrefix(item.Path, owner.RelPath+"/")
	}
	return summary, inFolder
}

func numberedNoteName(name string, n int) string {
	return suffixedName(name, " "+strconv.Itoa(n), true)
}

func (s *Service) ListNoteFolders(ctx context.Context, workspaceID string) (NoteFolderList, error) {
	if err := s.workspaceStatus(workspaceID); err != nil {
		return NoteFolderList{}, err
	}
	var out NoteFolderList
	err := s.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		rows, err := q.ListRegisteredNoteFolders(ctx, workspaceID)
		if err != nil {
			return err
		}
		out.Items = make([]NoteFolder, 0, len(rows))
		for _, row := range rows {
			out.Items = append(out.Items, NoteFolder{
				ID:   row.ID,
				Name: row.Name,
				Path: row.RelPath,
			})
		}
		return nil
	})
	return out, err
}

func (s *Service) ListNotes(ctx context.Context, workspaceID, parentID, rawCursor string, rawLimit int) (NoteList, error) {
	if err := s.workspaceStatus(workspaceID); err != nil {
		return NoteList{}, err
	}
	limit, err := pagination.NormalizeLimit(rawLimit)
	if err != nil {
		return NoteList{}, err
	}
	params := sqlcgen.ListNotesInRegisteredFoldersParams{
		WorkspaceID: workspaceID,
		PageSize:    int64(limit + 1),
	}
	scope := workspaceID + ":" + parentID + ":"
	if rawCursor != "" {
		cursor, err := pagination.DecodeCursor(rawCursor)
		if err != nil {
			return NoteList{}, err
		}
		key, ok := strings.CutPrefix(cursor.Timestamp, scope)
		if !ok {
			return NoteList{}, pagination.ErrInvalidCursor
		}
		modStr, lowerName, ok := strings.Cut(key, "\x00")
		if !ok {
			return NoteList{}, pagination.ErrInvalidCursor
		}
		modNs, err := strconv.ParseInt(modStr, 10, 64)
		if err != nil {
			return NoteList{}, pagination.ErrInvalidCursor
		}
		if _, err := id.Parse(id.PrefixItem, cursor.ID); err != nil {
			return NoteList{}, pagination.ErrInvalidCursor
		}
		params.HasCursor = 1
		params.AfterModifiedNs = modNs
		params.AfterName = lowerName
		params.AfterID = cursor.ID
	}

	var list NoteList
	err = s.store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		folders, err := q.ListRegisteredNoteFolders(ctx, workspaceID)
		if err != nil {
			return err
		}
		if parentID != "" {
			folder, err := findVisibleItem(ctx, q, workspaceID, parentID)
			if err != nil {
				return err
			}
			if folder.Kind != "folder" {
				return ErrNotFound
			}
			if _, ok := isWithinNoteFolder(folder.RelPath, folders); !ok {
				return ErrNotFound
			}
			params.FilterPrefixStart = folder.RelPath + "/"
			params.FilterPrefixEnd = folder.RelPath + "0"
		}
		rows, err := q.ListNotesInRegisteredFolders(ctx, params)
		if err != nil {
			return err
		}
		page, err := pagination.BuildPage(rows, limit, func(row sqlcgen.DriveItem) pagination.Cursor {
			return pagination.Cursor{
				Timestamp: scope + strconv.FormatInt(row.ModifiedNs, 10) + "\x00" + strings.ToLower(row.Name),
				ID:        row.ID,
			}
		})
		if err != nil {
			return err
		}
		items := make([]NoteSummary, 0, len(page.Items))
		for _, row := range page.Items {
			summary, _ := noteSummaryView(row, folders)
			items = append(items, summary)
		}
		list.Page = pagination.Page[NoteSummary]{
			Items:      items,
			NextCursor: page.NextCursor,
			HasMore:    page.HasMore,
		}
		return nil
	})
	return list, err
}

func (s *Service) GetNote(ctx context.Context, workspaceID, itemID string) (NoteDocument, error) {
	unlock := s.lockWorkspace(workspaceID)
	root, rows, err := s.resolveReadItems(ctx, workspaceID, []string{itemID})
	if err != nil {
		unlock()
		return NoteDocument{}, err
	}
	row := rows[0]
	if row.Kind != "file" {
		unlock()
		_ = root.Close()
		return NoteDocument{}, ErrNotFound
	}
	if !IsMarkdownName(row.Name) {
		unlock()
		_ = root.Close()
		return NoteDocument{}, ErrNotMarkdown
	}
	folders, err := s.store.Queries().ListRegisteredNoteFolders(ctx, workspaceID)
	unlock()
	defer root.Close()
	if err != nil {
		return NoteDocument{}, err
	}

	for range 2 {
		file, info, err := openIndexedFile(root, row)
		if err != nil {
			return NoteDocument{}, err
		}
		if info.Size() > MaxNoteBytes {
			_ = file.Close()
			return NoteDocument{}, ErrNoteTooLarge
		}
		raw, readErr := io.ReadAll(io.LimitReader(file, MaxNoteBytes+1))
		after, statErr := file.Stat()
		_ = file.Close()
		if readErr != nil {
			return NoteDocument{}, readErr
		}
		if len(raw) > MaxNoteBytes {
			return NoteDocument{}, ErrNoteTooLarge
		}
		if statErr != nil || selfWriteFingerprint(after) != selfWriteFingerprint(info) {
			continue
		}
		if !utf8.Valid(raw) {
			return NoteDocument{}, ErrInvalidUTF8
		}
		summary, inFolder := noteSummaryView(row, folders)
		summary.SizeBytes = int64(len(raw))
		summary.ModifiedAt = info.ModTime().UTC()
		return NoteDocument{
			NoteSummary:  summary,
			ETag:         uploadETag(workspaceID, row.RelPath, info),
			InNoteFolder: inFolder,
			Content:      string(raw),
		}, nil
	}
	return NoteDocument{}, ErrContentChanged
}

func (s *Service) CreateNote(ctx context.Context, workspaceID, parentID, rawName string, content []byte, options NoteCreateOptions) (NoteDocument, error) {
	if len(content) > MaxNoteBytes {
		return NoteDocument{}, ErrNoteTooLarge
	}
	if !utf8.Valid(content) {
		return NoteDocument{}, ErrInvalidUTF8
	}
	if rawName == "" {
		rawName = "Untitled.md"
		options.AutoNumber = true
	}
	name, err := normalizeName(rawName)
	if err != nil || !IsMarkdownName(name) {
		return NoteDocument{}, ErrInvalidName
	}
	if err := s.CheckWritable(ctx, workspaceID); err != nil {
		return NoteDocument{}, err
	}
	if err := s.workspaceStatus(workspaceID); err != nil {
		return NoteDocument{}, err
	}

	staging, err := s.openUploadStaging()
	if err != nil {
		return NoteDocument{}, err
	}
	defer staging.Close()
	stage := s.uploadStagePrefix() + uuid.NewString() + ".tmp"
	if err := stageBytes(staging, stage, bytes.NewReader(content)); err != nil {
		return NoteDocument{}, err
	}
	defer staging.Remove(stage)

	var replay *NoteDocument
	var etag string
	var folders []sqlcgen.DriveItem
	items, err := s.mutate(ctx, workspaceID, func(m *storageMutation) error {
		if options.Before != nil {
			replayed, err := options.Before(ctx, m.queries)
			replay = replayed
			if err != nil || replay != nil {
				return err
			}
		}
		var err error
		folders, err = m.queries.ListRegisteredNoteFolders(ctx, workspaceID)
		if err != nil {
			return err
		}
		var targetFolder sqlcgen.DriveItem
		if parentID == "" {
			if len(folders) == 0 {
				return ErrNoNoteFolder
			}
			targetFolder = folders[0]
		} else {
			targetFolder, err = findVisibleItem(ctx, m.queries, workspaceID, parentID)
			if err != nil {
				return err
			}
			if targetFolder.Kind != "folder" {
				return ErrNotFound
			}
			if _, ok := isWithinNoteFolder(targetFolder.RelPath, folders); !ok {
				return ErrNotFound
			}
		}
		parent, err := m.openFolder(targetFolder.RelPath)
		if err != nil {
			return err
		}
		defer parent.Close()

		for n := 1; n <= maxAutoNumberAttempts; n++ {
			candidate := name
			if n > 1 {
				candidate = numberedNoteName(name, n)
			}
			info, err := commitStagedFile(ctx, staging, parent, stage, candidate, stage, nil)
			if info != nil {
				rel := itemPath(targetFolder.RelPath, candidate)
				m.applied = append(m.applied, appliedMutation{entries: []foundItem{{
					relPath: rel, info: info, class: classify(candidate, false, visible),
				}}})
				etag = uploadETag(workspaceID, rel, info)
				if options.Remember != nil {
					m.finalize = func(ctx context.Context, q *sqlcgen.Queries, committed []Item) error {
						summary, inFolder := noteSummaryFromItem(firstItem(committed), folders)
						return options.Remember(ctx, q, NoteDocument{
							NoteSummary:  summary,
							ETag:         etag,
							InNoteFolder: inFolder,
							Content:      string(content),
						})
					}
				}
				return err
			}
			if errors.Is(err, ErrPartialMutation) {
				m.needsScan = true
			}
			if !errors.Is(err, ErrNameTaken) || !options.AutoNumber {
				return err
			}
		}
		return ErrNameTaken
	})
	if replay != nil {
		return *replay, err
	}
	if err != nil {
		return NoteDocument{}, err
	}
	summary, inFolder := noteSummaryFromItem(firstItem(items), folders)
	return NoteDocument{
		NoteSummary:  summary,
		ETag:         etag,
		InNoteFolder: inFolder,
		Content:      string(content),
	}, nil
}

func (s *Service) SaveNoteContent(ctx context.Context, workspaceID, itemID, ifMatch string, content []byte, authorize func(context.Context, *sqlcgen.Queries) error) (NoteSaveResult, error) {
	if len(content) > MaxNoteBytes {
		return NoteSaveResult{}, ErrNoteTooLarge
	}
	if !utf8.Valid(content) {
		return NoteSaveResult{}, ErrInvalidUTF8
	}
	if err := s.CheckWritable(ctx, workspaceID); err != nil {
		return NoteSaveResult{}, err
	}
	if err := s.workspaceStatus(workspaceID); err != nil {
		return NoteSaveResult{}, err
	}

	staging, err := s.openUploadStaging()
	if err != nil {
		return NoteSaveResult{}, err
	}
	defer staging.Close()
	stage := s.uploadStagePrefix() + uuid.NewString() + ".tmp"
	if err := stageBytes(staging, stage, bytes.NewReader(content)); err != nil {
		return NoteSaveResult{}, err
	}
	defer staging.Remove(stage)

	var etag string
	var folders []sqlcgen.DriveItem
	items, err := s.mutate(ctx, workspaceID, func(m *storageMutation) error {
		if authorize != nil {
			if err := authorize(ctx, m.queries); err != nil {
				return err
			}
		}
		row, err := findVisibleItem(ctx, m.queries, workspaceID, itemID)
		if err != nil {
			return err
		}
		if row.Kind != "file" {
			return ErrNotFound
		}
		if !IsMarkdownName(row.Name) {
			return ErrNotMarkdown
		}
		folders, err = m.queries.ListRegisteredNoteFolders(ctx, workspaceID)
		if err != nil {
			return err
		}
		parentPath := path.Dir(row.RelPath)
		parent, err := m.openFolder(parentPath)
		if err != nil {
			return err
		}
		defer parent.Close()

		var targetMode os.FileMode
		validateLive := func() error {
			// Local storage checks the live fingerprint immediately before atomic
			// rename. Outpost writes serialize under the Workspace mutation lock;
			// external tools write to the filesystem directly (see ADR-0013).
			info, err := liveItem(parent, row)
			if err != nil {
				return err
			}
			currentETag := uploadETag(workspaceID, row.RelPath, info)
			if currentETag != ifMatch {
				return &UploadConflict{
					Stale:      true,
					Name:       row.Name,
					ETag:       currentETag,
					ModifiedAt: info.ModTime().UTC(),
				}
			}
			targetMode = info.Mode().Perm()
			return nil
		}
		if err := validateLive(); err != nil {
			return err
		}
		// Preserve the existing file's permission bits across atomic replacement
		// so external sync tools (such as Syncthing) do not observe mode churn.
		if targetMode != 0 {
			if err := setStagedFileMode(staging, stage, targetMode); err != nil {
				return err
			}
		}
		info, err := commitStagedFile(ctx, staging, parent, stage, row.Name, stage, validateLive)
		if info != nil {
			m.applied = append(m.applied, appliedMutation{entries: []foundItem{{
				relPath: row.RelPath, info: info, class: classify(row.Name, false, visible), preserveIdentity: true,
			}}})
			etag = uploadETag(workspaceID, row.RelPath, info)
			return err
		}
		if errors.Is(err, ErrPartialMutation) {
			m.needsScan = true
		}
		return err
	})
	if err != nil {
		return NoteSaveResult{}, err
	}
	summary, inFolder := noteSummaryFromItem(firstItem(items), folders)
	return NoteSaveResult{
		NoteSummary:  summary,
		ETag:         etag,
		InNoteFolder: inFolder,
	}, nil
}

func (s *Service) RenameNote(ctx context.Context, workspaceID, itemID, rawName, ifMatch string, authorize func(context.Context, *sqlcgen.Queries) error) (NoteSaveResult, error) {
	name, err := normalizeName(rawName)
	if err != nil || !IsMarkdownName(name) {
		return NoteSaveResult{}, ErrInvalidName
	}
	var unchanged *NoteSaveResult
	var etag string
	var folders []sqlcgen.DriveItem
	items, err := s.mutate(ctx, workspaceID, func(m *storageMutation) error {
		if authorize != nil {
			if err := authorize(ctx, m.queries); err != nil {
				return err
			}
		}
		row, err := findVisibleItem(ctx, m.queries, workspaceID, itemID)
		if err != nil {
			return err
		}
		if row.Kind != "file" {
			return ErrNotFound
		}
		if !IsMarkdownName(row.Name) {
			return ErrNotMarkdown
		}
		folders, err = m.queries.ListRegisteredNoteFolders(ctx, workspaceID)
		if err != nil {
			return err
		}
		parentPath := path.Dir(row.RelPath)
		parent, err := m.openFolder(parentPath)
		if err != nil {
			return err
		}
		defer parent.Close()
		info, err := liveItem(parent, row)
		if err != nil {
			return err
		}
		liveETag := uploadETag(workspaceID, row.RelPath, info)
		if ifMatch != "" && liveETag != ifMatch {
			return &UploadConflict{
				Stale:      true,
				Name:       row.Name,
				ETag:       liveETag,
				ModifiedAt: info.ModTime().UTC(),
			}
		}
		if row.Name == name {
			summary, inFolder := noteSummaryView(row, folders)
			summary.SizeBytes = info.Size()
			summary.ModifiedAt = info.ModTime().UTC()
			unchanged = &NoteSaveResult{
				NoteSummary:  summary,
				ETag:         liveETag,
				InNoteFolder: inFolder,
			}
			return nil
		}
		err = m.moveObservedItem(ctx, parent, parent, parentPath, row, name, true, info, "")
		if len(m.applied) > 0 {
			committed := m.applied[len(m.applied)-1].entries[0]
			etag = uploadETag(workspaceID, committed.relPath, committed.info)
		}
		return err
	})
	if unchanged != nil {
		return *unchanged, err
	}
	if err != nil {
		return NoteSaveResult{}, err
	}
	summary, inFolder := noteSummaryFromItem(firstItem(items), folders)
	return NoteSaveResult{
		NoteSummary:  summary,
		ETag:         etag,
		InNoteFolder: inFolder,
	}, nil
}
