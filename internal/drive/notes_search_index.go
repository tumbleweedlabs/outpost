package drive

import (
	"bytes"
	"context"
	"database/sql"
	"errors"
	"strings"
	"unicode/utf8"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/fts"
	"github.com/tumbleweedlabs/outpost/internal/notemeta"
)

type noteProjection struct {
	notemeta.Metadata
	previewMarkdown string
	body            string
	references      []notemeta.Reference
	properties      []notemeta.Property
}

func detectNoteSearch(ctx context.Context, store *db.Store) bool {
	var name string
	return store.Reader().QueryRowContext(ctx,
		"SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'notes_fts_entries'").Scan(&name) == nil
}

type noteProjectionOptions struct {
	metadata bool
	preview  bool
	search   bool
	links    bool
}

func (s *Service) noteProjectionOptions() noteProjectionOptions {
	return noteProjectionOptions{
		metadata: s.noteMetadataEnabled,
		preview:  s.notePreviewEnabled,
		search:   s.noteSearchEnabled,
		links:    s.noteLinksEnabled,
	}
}

func parseNoteProjection(source []byte, options noteProjectionOptions) noteProjection {
	if len(source) > maxIndexedNoteBytes {
		source = nil
	}
	doc := notemeta.Parse(source)
	projection := noteProjection{Metadata: doc.Metadata}
	if options.preview {
		bom := len(source) - len(bytes.TrimPrefix(source, []byte{0xef, 0xbb, 0xbf}))
		projection.previewMarkdown = notePreviewPrefix(doc.Body, doc.BodyOffset > bom)
	}
	if options.search {
		projection.body = normalizeDriveSearchBody([]byte(doc.SearchText()))
		projection.properties = doc.Properties
	}
	if options.links {
		projection.references = doc.References()
	}
	return projection
}

func notePreviewPrefix(body []byte, strippedFrontmatter bool) string {
	if len(body) == 0 {
		return ""
	}
	// If valid YAML frontmatter was already stripped and the remaining body
	// opens with a `---` horizontal rule, prepend a newline so client-side
	// frontmatter stripping never mistakes it for unclosed YAML.
	if strippedFrontmatter && startsWithFrontmatterFence(body) {
		limit := min(len(body), notePreviewBytes-1)
		prefix := make([]byte, 0, limit+1)
		prefix = append(prefix, '\n')
		prefix = append(prefix, body[:limit]...)
		return validUTF8Prefix(prefix)
	}
	return validUTF8Prefix(body[:min(len(body), notePreviewBytes)])
}

func startsWithFrontmatterFence(body []byte) bool {
	if !bytes.HasPrefix(body, []byte("---")) {
		return false
	}
	rest := body[3:]
	return bytes.HasPrefix(rest, []byte("\n")) || bytes.HasPrefix(rest, []byte("\r\n"))
}

// validUTF8Prefix returns raw as a valid UTF-8 string after dropping at most
// one incomplete UTF-8 rune split at the end of a bounded read. If the
// remaining bytes are still invalid UTF-8, it returns "".
func validUTF8Prefix(raw []byte) string {
	end := len(raw)
	for cut := 0; cut < utf8.UTFMax && cut < len(raw); cut++ {
		if utf8.Valid(raw[:end-cut]) {
			return string(raw[:end-cut])
		}
	}
	return ""
}

// writeNoteSearchTx publishes only the projection of current, eligible metadata.
// The mapping's lifecycle follows note_metadata, while the search query also
// joins canonical metadata for live eligibility and Workspace isolation.
func writeNoteSearchTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, itemID, version string, projection noteProjection, changed, propertiesEnabled bool) (bool, error) {
	var rowID int64
	err := q.DB().QueryRowContext(ctx, `
		INSERT INTO notes_fts_entries (workspace_id, item_id)
		SELECT workspace_id, item_id FROM indexed_note_metadata
		WHERE workspace_id = ? AND item_id = ? AND content_version = ?
		ON CONFLICT (workspace_id, item_id) DO UPDATE SET item_id = excluded.item_id WHERE ?
		RETURNING fts_rowid`, workspaceID, itemID, version, changed).Scan(&rowID)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	if changed {
		if _, err := q.DB().ExecContext(ctx, "DELETE FROM notes_fts WHERE rowid = ?", rowID); err != nil {
			return false, err
		}
	}
	headings := make([]string, len(projection.Headings))
	for i, heading := range projection.Headings {
		headings[i] = heading.Text
	}
	columns := "rowid, ws_token, item_id, title, name, headings, tags, aliases, rel_path, body_text"
	values := "?, ?, item_id, title, substr(name, 1, length(name) - 3), ?, ?, ?, rel_path, ?"
	args := []any{rowID, fts.WorkspaceToken(workspaceID), strings.Join(headings, " "), strings.Join(projection.Tags, " "),
		strings.Join(projection.Aliases, " "), projection.body}
	if propertiesEnabled {
		properties, err := writeNoteSearchProperties(ctx, q, rowID, projection.properties, changed)
		if err != nil {
			return false, err
		}
		columns += ", properties"
		values += ", ?"
		args = append(args, properties)
	}
	args = append(args, workspaceID, itemID, version)
	_, err = q.DB().ExecContext(ctx, "INSERT INTO notes_fts ("+columns+") SELECT "+values+
		" FROM indexed_note_metadata WHERE workspace_id = ? AND item_id = ? AND content_version = ?", args...)
	return err == nil, err
}
