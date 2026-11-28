package drive

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"path"
	"strings"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/notemeta"
)

const maxRelatedLinks = 100

type RelatedNoteLink struct {
	Note        NoteLinkTarget  `json:"note" doc:"Note containing the reference."`
	Target      *NoteLinkTarget `json:"target,omitempty" doc:"Current destination when resolved."`
	Destination string          `json:"destination" doc:"Destination text, including a heading when present."`
	Embed       bool            `json:"embed" doc:"True for an Obsidian embed or Markdown image."`
	Label       string          `json:"label,omitempty" doc:"Explicit wikilink display label or embed modifier."`
	Line        int             `json:"line" doc:"One-based line number of the reference."`
	Excerpt     string          `json:"excerpt" doc:"Bounded source text around the reference."`
	HeadingLine int             `json:"heading_line,omitempty" doc:"One-based line of the matching destination heading."`
}

type RelatedNoteLinks struct {
	Backlinks          []RelatedNoteLink `json:"backlinks"`
	Outgoing           []RelatedNoteLink `json:"outgoing"`
	BacklinksTruncated bool              `json:"backlinks_truncated"`
	OutgoingTruncated  bool              `json:"outgoing_truncated"`
}

func detectNoteLinks(ctx context.Context, store *db.Store) bool {
	var name string
	return store.Reader().QueryRowContext(ctx,
		`SELECT name FROM sqlite_master WHERE type = 'view' AND name = 'indexed_note_link_sources'`).Scan(&name) == nil
}

func noteLinkLookupKey(target string) string {
	if target == "" {
		return ""
	}
	return db.FoldText(noteTitle(path.Base(target)))
}

func writeNoteReferencesTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, itemID, version string, refs []notemeta.Reference) (bool, error) {
	result, err := q.DB().ExecContext(ctx, `
		INSERT INTO note_link_sources (workspace_id, item_id, content_version)
		SELECT workspace_id, item_id, content_version FROM indexed_note_metadata
		WHERE workspace_id = ? AND item_id = ? AND content_version = ?
		ON CONFLICT (workspace_id, item_id) DO UPDATE SET content_version = excluded.content_version
		WHERE note_link_sources.content_version <> excluded.content_version`, workspaceID, itemID, version)
	if err != nil {
		return false, err
	}
	count, err := result.RowsAffected()
	if err != nil || count == 0 {
		return false, err
	}
	if _, err := q.DB().ExecContext(ctx, `DELETE FROM note_links WHERE workspace_id = ? AND item_id = ?`, workspaceID, itemID); err != nil {
		return false, err
	}
	if len(refs) > 0 {
		stmt, err := q.DB().PrepareContext(ctx, `
			INSERT INTO note_links (workspace_id, item_id, ordinal, lookup_key, syntax, embed, target, fragment, label, line, excerpt, target_start, target_end)
			VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
		if err != nil {
			return false, err
		}
		defer stmt.Close()
		for i, ref := range refs {
			if _, err := stmt.ExecContext(ctx, workspaceID, itemID, i, noteLinkLookupKey(ref.Target), ref.Syntax,
				ref.Embed, ref.Target, ref.Fragment, ref.Label, ref.Line, ref.Excerpt, ref.TargetStart, ref.TargetEnd); err != nil {
				return false, err
			}
		}
	}
	return true, nil
}

// IndexedNoteReference identifies an occurrence and the exact indexed source
// version on which its byte span is valid. See the Notes link index documentation
// for the pre-move snapshot and conditional-write contract.
type IndexedNoteReference struct {
	Note           NoteLinkTarget
	ContentVersion string
	notemeta.Reference
}

const noteReferenceColumns = `
	SELECT s.item_id, s.name, s.rel_path, s.note_folder_id, f.rel_path, s.content_version,
		l.syntax, l.embed, l.target, l.fragment, l.label, l.line, l.excerpt, l.target_start, l.target_end
	FROM note_links AS l
	JOIN `

const noteReferenceSourceJoin = ` AS s ON s.workspace_id = l.workspace_id AND s.item_id = l.item_id
	JOIN active_note_folders AS f ON f.workspace_id = s.workspace_id AND f.item_id = s.note_folder_id
	WHERE l.workspace_id = ?`

const selectNoteReferences = noteReferenceColumns + "indexed_note_link_sources" + noteReferenceSourceJoin

const selectNoteReferencesWithStale = noteReferenceColumns + `(
	SELECT e.workspace_id, e.item_id, e.note_folder_id, v.content_version, i.name, i.rel_path
	FROM eligible_notes AS e
	JOIN note_link_sources AS v ON v.workspace_id = e.workspace_id AND v.item_id = e.item_id
	JOIN drive_items AS i ON i.workspace_id = e.workspace_id AND i.id = e.item_id
)` + noteReferenceSourceJoin

func scanNoteReference(rows *sql.Rows, source *noteLinkContext) (IndexedNoteReference, error) {
	ref := IndexedNoteReference{}
	err := rows.Scan(&ref.Note.ID, &ref.Note.Name, &ref.Note.Path, &source.folderID, &source.folderPath, &ref.ContentVersion,
		&ref.Syntax, &ref.Embed, &ref.Target, &ref.Fragment, &ref.Label, &ref.Line, &ref.Excerpt, &ref.TargetStart, &ref.TargetEnd)
	ref.Note.InNoteFolder = true
	source.source = ref.Note
	return ref, err
}

// IncomingNoteReferencesTx visits current occurrences resolving to targetID in
// the supplied Workspace snapshot. Call it before changing canonical paths.
// The visitor can collect occurrences and stop by returning false. Keep writes
// and storage I/O outside the visitor while the snapshot cursor is open.
func IncomingNoteReferencesTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, targetID string, visit func(IndexedNoteReference) bool) error {
	return incomingNoteReferencesTx(ctx, q, workspaceID, targetID, false, visit)
}

func incomingNoteReferencesTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, targetID string, includeStale bool, visit func(IndexedNoteReference) bool) error {
	target, err := findVisibleItem(ctx, q, workspaceID, targetID)
	if err != nil {
		return err
	}
	if target.Kind != "file" || target.Classification != visible {
		return ErrNotFound
	}
	keys := []string{noteLinkLookupKey(target.Name)}
	if IsMarkdownName(target.Name) {
		var aliases []byte
		err := q.DB().QueryRowContext(ctx, `
			SELECT aliases FROM indexed_note_metadata WHERE workspace_id = ? AND item_id = ?`, workspaceID, targetID).Scan(&aliases)
		if err == nil {
			var values []string
			if err := json.Unmarshal(aliases, &values); err != nil {
				return err
			}
			for _, alias := range values {
				keys = append(keys, noteLinkLookupKey(alias))
			}
		} else if !errors.Is(err, sql.ErrNoRows) {
			return err
		}
	}
	rawKeys, err := json.Marshal(keys)
	if err != nil {
		return err
	}
	query := selectNoteReferences
	if includeStale {
		// Keep recognizable occurrences for skip reporting. Their stored
		// version still guards the byte spans at publication.
		query = selectNoteReferencesWithStale
	}
	rows, err := q.DB().QueryContext(ctx, query+`
		AND l.lookup_key IN (SELECT value FROM json_each(?))
		ORDER BY l.item_id, l.ordinal`, workspaceID, string(rawKeys))
	if err != nil {
		return err
	}
	defer rows.Close()
	source := noteLinkContext{q: q, workspaceID: workspaceID}
	for rows.Next() {
		ref, err := scanNoteReference(rows, &source)
		if err != nil {
			return err
		}
		match, err := source.resolveReference(ctx, ref.Reference)
		if err != nil {
			return err
		}
		if match != nil && match.ID == targetID && !visit(ref) {
			return nil
		}
	}
	return rows.Err()
}

func (source noteLinkContext) resolveWikiTarget(ctx context.Context, target string, embed bool) (WikilinkResolution, error) {
	// Keep image embeds aligned with the existing attachment widget.
	image := embed && isWikiImageName(target)
	if !image {
		result, err := source.wikiNote(ctx, target)
		if err != nil || result.Status != "missing" || (!embed && path.Ext(target) == "" && !strings.HasPrefix(target, "/")) {
			return result, err
		}
	}
	item, err := resolveWikiAttachment(ctx, source.q, source.workspaceID, source.folderPath, target)
	match, err := source.linkTarget(ctx, item, err)
	if err != nil || match == nil {
		return WikilinkResolution{Status: "missing"}, err
	}
	return resolvedWikilink(*match), nil
}

func (source noteLinkContext) resolveReference(ctx context.Context, ref notemeta.Reference) (*NoteLinkTarget, error) {
	if ref.Syntax == "wiki" {
		result, err := source.resolveWikiTarget(ctx, ref.Target, ref.Embed)
		return result.Target, err
	}
	if ref.Target == "" {
		return &source.source, nil
	}
	if !relativeAttachmentTarget(ref.Target) {
		return nil, nil
	}
	item, err := attachmentAtPath(ctx, source.q, source.workspaceID, path.Join(path.Dir(source.source.Path), ref.Target))
	return source.linkTarget(ctx, item, err)
}

func isWikiImageName(target string) bool {
	switch strings.ToLower(path.Ext(target)) {
	case ".apng", ".avif", ".bmp", ".gif", ".jpg", ".jpeg", ".png", ".svg", ".webp":
		return true
	default:
		return false
	}
}

func (source noteLinkContext) linkTarget(ctx context.Context, item sqlcgen.DriveItem, err error) (*NoteLinkTarget, error) {
	if errors.Is(err, ErrNotFound) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	target := &NoteLinkTarget{ID: item.ID, Name: item.Name, Path: item.RelPath}
	if IsMarkdownName(item.Name) {
		err := source.q.DB().QueryRowContext(ctx, `
			SELECT true FROM eligible_notes WHERE workspace_id = ? AND item_id = ?`, source.workspaceID, target.ID).Scan(&target.InNoteFolder)
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return nil, err
		}
	}
	return target, nil
}

func relatedNoteLink(ref IndexedNoteReference, target *NoteLinkTarget) RelatedNoteLink {
	dest := ref.Target
	if ref.Fragment != "" {
		dest += "#" + ref.Fragment
	}
	return RelatedNoteLink{Note: ref.Note, Target: target, Destination: dest, Embed: ref.Embed, Label: ref.Label, Line: ref.Line, Excerpt: ref.Excerpt}
}

func (s *Service) RelatedNoteLinks(ctx context.Context, workspaceID, noteID string) (RelatedNoteLinks, error) {
	result := RelatedNoteLinks{Backlinks: []RelatedNoteLink{}, Outgoing: []RelatedNoteLink{}}
	if !s.noteLinksEnabled {
		return result, ErrUnavailable
	}
	err := s.readNoteLinks(ctx, workspaceID, func(q *sqlcgen.Queries) error {
		source, err := newNoteLinkContext(ctx, q, workspaceID, noteID)
		if err != nil {
			return err
		}
		err = IncomingNoteReferencesTx(ctx, q, workspaceID, noteID, func(ref IndexedNoteReference) bool {
			if ref.Note.ID == noteID {
				return true
			}
			if len(result.Backlinks) == maxRelatedLinks {
				result.BacklinksTruncated = true
				return false
			}
			result.Backlinks = append(result.Backlinks, relatedNoteLink(ref, &source.source))
			return true
		})
		if err != nil {
			return err
		}
		rows, err := q.DB().QueryContext(ctx, selectNoteReferences+` AND l.item_id = ? ORDER BY l.ordinal LIMIT ?`,
			workspaceID, noteID, maxRelatedLinks+1)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			if len(result.Outgoing) == maxRelatedLinks {
				result.OutgoingTruncated = true
				break
			}
			ref, err := scanNoteReference(rows, &source)
			if err != nil {
				return err
			}
			target, err := source.resolveReference(ctx, ref.Reference)
			if err != nil {
				return err
			}
			link := relatedNoteLink(ref, target)
			if target != nil && target.InNoteFolder {
				link.HeadingLine, err = source.headingLine(ctx, target.ID, ref.Fragment)
				if err != nil {
					return err
				}
			}
			result.Outgoing = append(result.Outgoing, link)
		}
		return rows.Err()
	})
	return result, err
}
