package drive

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"path"
	"strings"
	"unicode"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/notemeta"
)

var ErrWikilinkUnavailable = errors.New("drive: the wikilink cannot create a Note at that destination")

type NoteLinkTarget struct {
	ID           string `json:"id"`
	Name         string `json:"name"`
	Path         string `json:"path"`
	InNoteFolder bool   `json:"in_note_folder"`
}

type WikilinkResolution struct {
	Status      string          `json:"status" enum:"resolved,missing,ambiguous"`
	Target      *NoteLinkTarget `json:"target,omitempty"`
	HeadingLine int             `json:"heading_line,omitempty" doc:"One-based source line of the matching heading, if indexed."`
	Creatable   bool            `json:"creatable" doc:"The target names a missing Note in an existing folder where creation can be attempted."`
}

type noteLinkContext struct {
	q           *sqlcgen.Queries
	workspaceID string
	source      NoteLinkTarget
	folderID    string
	folderPath  string
}

func newNoteLinkContext(ctx context.Context, q *sqlcgen.Queries, workspaceID, sourceID string) (noteLinkContext, error) {
	var source noteLinkContext
	source.q, source.workspaceID = q, workspaceID
	err := q.DB().QueryRowContext(ctx, `
		SELECT i.id, i.name, i.rel_path, e.note_folder_id, f.rel_path
		FROM eligible_notes AS e
		JOIN drive_items AS i ON i.workspace_id = e.workspace_id AND i.id = e.item_id
		JOIN active_note_folders AS f ON f.workspace_id = e.workspace_id AND f.item_id = e.note_folder_id
		WHERE e.workspace_id = ? AND e.item_id = ?`, workspaceID, sourceID).
		Scan(&source.source.ID, &source.source.Name, &source.source.Path, &source.folderID, &source.folderPath)
	source.source.InNoteFolder = true
	if errors.Is(err, sql.ErrNoRows) {
		err = ErrNotFound
	}
	return source, err
}

func (s *Service) readNoteLinks(ctx context.Context, workspaceID string, read func(*sqlcgen.Queries) error) error {
	s.TouchWorkspace(workspaceID)
	if err := s.workspaceStatus(workspaceID); err != nil {
		return err
	}
	return s.store.ReadTx(ctx, func(_ context.Context, q *sqlcgen.Queries) error { return read(q) })
}

func (s *Service) ResolveWikilink(ctx context.Context, workspaceID, noteID, target string) (WikilinkResolution, error) {
	var result WikilinkResolution
	err := s.readNoteLinks(ctx, workspaceID, func(q *sqlcgen.Queries) error {
		source, err := newNoteLinkContext(ctx, q, workspaceID, noteID)
		if err != nil {
			return err
		}
		targetPath, heading, _ := notemeta.SplitWikilink(target)
		result, err = source.resolveWikiTarget(ctx, targetPath, false)
		if err != nil {
			return err
		}
		if result.Target != nil && result.Target.InNoteFolder {
			result.HeadingLine, err = source.headingLine(ctx, result.Target.ID, heading)
		} else if result.Status == "missing" {
			var destination string
			destination, _, err = source.createDestination(ctx, targetPath)
			result.Creatable = destination != ""
		}
		return err
	})
	return result, err
}

func resolvedWikilink(target NoteLinkTarget) WikilinkResolution {
	return WikilinkResolution{Status: "resolved", Target: &target}
}

func wikiPath(value string) bool {
	return value != "" && !strings.ContainsAny(value, "\\\x00[]|#\r\n")
}

func workspacePath(value string) bool {
	return value != "." && value != ".." && !strings.HasPrefix(value, "../") && path.Clean(value) == value
}

func markdownPath(value string) string {
	if IsMarkdownName(path.Base(value)) {
		return value
	}
	return value + ".md"
}

func (source noteLinkContext) wikiNote(ctx context.Context, target string) (WikilinkResolution, error) {
	missing := WikilinkResolution{Status: "missing"}
	if target == "" {
		return resolvedWikilink(source.source), nil
	}
	if !wikiPath(target) {
		return missing, nil
	}

	if strings.HasPrefix(target, "/") || strings.HasPrefix(target, "./") || strings.HasPrefix(target, "../") {
		exact := strings.TrimPrefix(target, "/")
		if !strings.HasPrefix(target, "/") {
			exact = path.Join(path.Dir(source.source.Path), target)
		}
		if !workspacePath(exact) {
			return missing, nil
		}
		// Full paths can disambiguate external filenames that differ only by case.
		result, err := source.findWikiNote(ctx, "i.rel_path = ?", markdownPath(exact))
		if err != nil || result.Status != "missing" {
			return result, err
		}
		return source.findWikiNote(ctx, "outpost_filename_key(i.rel_path) = ?", db.FoldText(markdownPath(exact)))
	}
	if !workspacePath(target) {
		return missing, nil
	}
	full := markdownPath(target)
	name := db.FoldText(path.Base(full))
	predicate := "outpost_filename_key(i.name) = ?"
	args := []any{name}
	if strings.Contains(target, "/") {
		folded := db.FoldText(full)
		predicate += " AND (outpost_filename_key(i.rel_path) = ? OR substr(outpost_filename_key(i.rel_path), -length(?)) = ?)"
		args = append(args, folded, "/"+folded, "/"+folded)
	}
	result, err := source.findWikiNote(ctx, predicate+" AND e.note_folder_id = ?", append(args, source.folderID)...)
	if err != nil || result.Status != "missing" {
		return result, err
	}
	bare := !strings.Contains(target, "/")
	if bare {
		result, err = source.findWikiAlias(ctx, target, source.folderID)
		if err != nil || result.Status != "missing" {
			return result, err
		}
	}
	result, err = source.findWikiNote(ctx, predicate, args...)
	if err != nil || result.Status != "missing" || !bare {
		return result, err
	}
	return source.findWikiAlias(ctx, target, "")
}

func (source noteLinkContext) findWikiAlias(ctx context.Context, alias, folderID string) (WikilinkResolution, error) {
	return source.findWikiNote(ctx, `
		(? = '' OR e.note_folder_id = ?) AND EXISTS (
			SELECT 1 FROM indexed_note_metadata AS m, json_each(m.aliases) AS a
			WHERE m.workspace_id = e.workspace_id AND m.item_id = e.item_id AND outpost_filename_key(a.value) = ?
		)`, folderID, folderID, db.FoldText(alias))
}

func (source noteLinkContext) findWikiNote(ctx context.Context, predicate string, args ...any) (WikilinkResolution, error) {
	rows, err := source.q.DB().QueryContext(ctx, `
		SELECT i.id, i.name, i.rel_path
		FROM drive_items AS i
		JOIN eligible_notes AS e ON e.workspace_id = i.workspace_id AND e.item_id = i.id
		WHERE i.workspace_id = ? AND (`+predicate+`) LIMIT 2`, append([]any{source.workspaceID}, args...)...)
	if err != nil {
		return WikilinkResolution{}, err
	}
	defer rows.Close()
	if !rows.Next() {
		return WikilinkResolution{Status: "missing"}, rows.Err()
	}
	result := NoteLinkTarget{InNoteFolder: true}
	if err := rows.Scan(&result.ID, &result.Name, &result.Path); err != nil {
		return WikilinkResolution{}, err
	}
	if rows.Next() {
		return WikilinkResolution{Status: "ambiguous"}, nil
	}
	return resolvedWikilink(result), rows.Err()
}

func (source noteLinkContext) headings(ctx context.Context, id string) ([]notemeta.Heading, error) {
	var headings []notemeta.Heading
	var raw []byte
	err := source.q.DB().QueryRowContext(ctx, `
		SELECT headings FROM indexed_note_metadata WHERE workspace_id = ? AND item_id = ?`, source.workspaceID, id).Scan(&raw)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	err = json.Unmarshal(raw, &headings)
	return headings, err
}

func headingSlug(value string) string {
	value = strings.Map(func(r rune) rune {
		if unicode.IsPunct(r) && r != '-' && r != '_' {
			return -1
		}
		return r
	}, db.FoldText(value))
	return strings.Join(strings.Fields(value), "-")
}

func (source noteLinkContext) headingLine(ctx context.Context, id, heading string) (int, error) {
	if heading == "" {
		return 0, nil
	}
	headings, err := source.headings(ctx, id)
	if err != nil {
		return 0, err
	}
	var slugLine int
	for _, h := range headings {
		if db.FoldText(h.Text) == db.FoldText(heading) {
			return h.Line, nil
		}
		if slugLine == 0 && headingSlug(h.Text) == db.FoldText(heading) {
			slugLine = h.Line
		}
	}
	return slugLine, nil
}

func (source noteLinkContext) createDestination(ctx context.Context, target string) (string, string, error) {
	if !wikiPath(target) || strings.HasSuffix(target, "/") {
		return "", "", nil
	}
	var paths []string
	switch {
	case strings.HasPrefix(target, "/"):
		paths = []string{strings.TrimPrefix(target, "/")}
	case strings.HasPrefix(target, "./"), strings.HasPrefix(target, "../"), !strings.Contains(target, "/"):
		paths = []string{path.Join(path.Dir(source.source.Path), target)}
	case workspacePath(target):
		paths = []string{path.Join(source.folderPath, target), target}
	}
	for _, rel := range paths {
		if !workspacePath(rel) {
			continue
		}
		dir, rawName := path.Split(rel)
		dir = strings.TrimSuffix(dir, "/")
		name, err := normalizeName(markdownPath(rawName))
		if err != nil || classify(name, false, visible) != visible {
			continue
		}
		var id string
		err = source.q.DB().QueryRowContext(ctx, `
			SELECT i.id FROM drive_items AS i JOIN active_note_folders AS f ON f.workspace_id = i.workspace_id
			 AND (i.rel_path = f.rel_path OR (i.rel_path >= f.rel_path || '/' AND i.rel_path < f.rel_path || '0'))
			WHERE i.workspace_id = ? AND i.rel_path = ? AND i.kind = 'folder' AND i.classification = 'visible' AND i.missing_since = 0`,
			source.workspaceID, dir).Scan(&id)
		if !errors.Is(err, sql.ErrNoRows) {
			return id, name, err
		}
	}
	return "", "", nil
}

func (s *Service) CreateWikilinkNote(ctx context.Context, workspaceID, sourceID, target string, authorize func(context.Context, *sqlcgen.Queries) error) (NoteDocument, error) {
	targetPath, _, _ := notemeta.SplitWikilink(target)
	return s.CreateNote(ctx, workspaceID, "", "", nil, NoteCreateOptions{
		Before: func(ctx context.Context, q *sqlcgen.Queries) (*NoteDocument, error) {
			return nil, authorize(ctx, q)
		},
		wikilinkDestination: func(ctx context.Context, q *sqlcgen.Queries) (string, string, error) {
			source, err := newNoteLinkContext(ctx, q, workspaceID, sourceID)
			if err != nil {
				return "", "", err
			}
			match, err := source.resolveWikiTarget(ctx, targetPath, false)
			if err != nil {
				return "", "", err
			}
			if match.Status != "missing" {
				return "", "", ErrWikilinkUnavailable
			}
			parent, name, err := source.createDestination(ctx, targetPath)
			if err == nil && parent == "" {
				err = ErrWikilinkUnavailable
			}
			return parent, name, err
		},
	})
}
