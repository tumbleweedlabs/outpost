package drive

import (
	"context"
	"encoding/json"
	"strings"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/notemeta"
	"golang.org/x/text/cases"
	"golang.org/x/text/unicode/norm"
)

func detectNoteProperties(ctx context.Context, store *db.Store) bool {
	var name string
	return store.Reader().QueryRowContext(ctx,
		"SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'note_search_properties'").Scan(&name) == nil
}

func notePropertyKey(value string) string {
	return norm.NFC.String(cases.Fold().String(strings.TrimSpace(value)))
}

func writeNoteSearchProperties(ctx context.Context, q *sqlcgen.Queries, rowID int64, properties []notemeta.Property, changed bool) (string, error) {
	if changed {
		if _, err := q.DB().ExecContext(ctx, "DELETE FROM note_search_properties WHERE fts_rowid = ?", rowID); err != nil {
			return "", err
		}
	}
	type propertyRow struct {
		Name   string   `json:"name"`
		Key    string   `json:"key"`
		Values []string `json:"values"`
	}
	records := make([]propertyRow, 0, len(properties))
	var text strings.Builder
	for _, property := range properties {
		text.WriteString(property.Name)
		text.WriteByte('\n')
		values := make([]string, len(property.Values))
		for i, value := range property.Values {
			values[i] = notePropertyKey(value)
			text.WriteString(value)
			text.WriteByte('\n')
		}
		records = append(records, propertyRow{property.Name, notePropertyKey(property.Name), values})
	}
	if len(records) > 0 {
		raw, err := json.Marshal(records)
		if err != nil {
			return "", err
		}
		if _, err := q.DB().ExecContext(ctx, `
			INSERT INTO note_search_properties (fts_rowid, name, name_key, values_json)
			SELECT ?, value ->> 'name', value ->> 'key', value -> 'values' FROM json_each(?)`, rowID, string(raw)); err != nil {
			return "", err
		}
	}
	return normalizeDriveSearchBody([]byte(text.String())), nil
}

func (s *Service) SuggestNotePropertyNames(ctx context.Context, workspaceID, prefix string) ([]string, error) {
	if err := s.workspaceStatus(workspaceID); err != nil {
		return nil, err
	}
	names := []string{}
	if !s.notePropertiesEnabled {
		return names, nil
	}
	rows, err := s.store.Reader().QueryContext(ctx, `
		SELECT min(property.name) FROM notes_fts_entries AS entry
		JOIN indexed_note_metadata AS note ON note.workspace_id = entry.workspace_id AND note.item_id = entry.item_id
		CROSS JOIN note_search_properties AS property ON property.fts_rowid = entry.fts_rowid
		WHERE entry.workspace_id = ? AND instr(property.name_key, ?) = 1
		GROUP BY property.name_key
		ORDER BY property.name_key
		LIMIT 20`, workspaceID, notePropertyKey(prefix))
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	for rows.Next() {
		var name string
		if err := rows.Scan(&name); err != nil {
			return nil, err
		}
		names = append(names, name)
	}
	return names, rows.Err()
}
