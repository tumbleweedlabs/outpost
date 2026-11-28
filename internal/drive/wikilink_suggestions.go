package drive

import (
	"context"
	"encoding/json"
	"path"
	"strings"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/notemeta"
)

const maxWikilinkSuggestions = 20

type WikilinkSuggestion struct {
	Target string `json:"target" doc:"Text to insert inside the wikilink brackets."`
	Label  string `json:"label"`
	Path   string `json:"path"`
}

type WikilinkSuggestions struct {
	Items []WikilinkSuggestion `json:"items"`
}

func (s *Service) SuggestWikilinks(ctx context.Context, workspaceID, noteID, query string) (WikilinkSuggestions, error) {
	result := WikilinkSuggestions{Items: []WikilinkSuggestion{}}
	err := s.readNoteLinks(ctx, workspaceID, func(q *sqlcgen.Queries) error {
		source, err := newNoteLinkContext(ctx, q, workspaceID, noteID)
		if err != nil {
			return err
		}
		target, heading, hasHeading := strings.Cut(query, "#")
		if hasHeading {
			result.Items, err = source.suggestHeadings(ctx, strings.TrimSpace(target), heading)
		} else {
			result.Items, err = source.suggestNotes(ctx, strings.TrimSpace(target))
		}
		return err
	})
	return result, err
}

func (source noteLinkContext) suggestHeadings(ctx context.Context, target, query string) ([]WikilinkSuggestion, error) {
	items := []WikilinkSuggestion{}
	match, err := source.wikiNote(ctx, target)
	if err != nil || match.Target == nil {
		return items, err
	}
	headings, err := source.headings(ctx, match.Target.ID)
	if err != nil {
		return nil, err
	}
	query = db.FoldText(strings.TrimSpace(query))
	for _, heading := range headings {
		if wikiPath(heading.Text) && (strings.Contains(db.FoldText(heading.Text), query) || strings.Contains(headingSlug(heading.Text), query)) {
			items = append(items, WikilinkSuggestion{Target: target + "#" + heading.Text, Label: heading.Text, Path: match.Target.Path})
			if len(items) >= maxWikilinkSuggestions {
				break
			}
		}
	}
	return items, nil
}

func (source noteLinkContext) suggestNotes(ctx context.Context, query string) ([]WikilinkSuggestion, error) {
	key := db.FoldText(query)
	rows, err := source.q.DB().QueryContext(ctx, `
		SELECT i.id, i.name, i.rel_path, COALESCE(m.aliases, '[]')
		FROM eligible_notes AS e
		JOIN drive_items AS i ON i.workspace_id = e.workspace_id AND i.id = e.item_id
		LEFT JOIN note_metadata AS m ON m.workspace_id = e.workspace_id AND m.item_id = e.item_id AND m.content_version = e.content_version
		WHERE e.workspace_id = ? AND (
			instr(outpost_filename_key(i.name), ?) > 0 OR instr(outpost_filename_key(i.rel_path), ?) > 0 OR instr(outpost_filename_key(m.title), ?) > 0 OR
			EXISTS (SELECT 1 FROM json_each(m.aliases) AS a WHERE instr(outpost_filename_key(a.value), ?) > 0)
		)
		ORDER BY e.note_folder_id = ? DESC, instr(outpost_filename_key(i.name), ?) = 1 DESC, outpost_filename_key(i.name), i.rel_path
		LIMIT ?`, source.workspaceID, key, key, key, key, source.folderID, key, maxWikilinkSuggestions)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	items := []WikilinkSuggestion{}
	for rows.Next() {
		var target NoteLinkTarget
		var raw []byte
		if err := rows.Scan(&target.ID, &target.Name, &target.Path, &raw); err != nil {
			return nil, err
		}
		wiki, err := source.shortestWikilink(ctx, target)
		if err != nil {
			return nil, err
		}
		if wiki == "" {
			continue
		}
		label := noteTitle(target.Name)
		if query != "" && !strings.Contains(db.FoldText(label), key) {
			var aliases []string
			if err := json.Unmarshal(raw, &aliases); err != nil {
				return nil, err
			}
			for _, alias := range aliases {
				if wikiPath(alias) && strings.Contains(db.FoldText(alias), key) {
					label, wiki = alias, wiki+"|"+alias
					break
				}
			}
		}
		items = append(items, WikilinkSuggestion{Target: wiki, Label: label, Path: target.Path})
	}
	return items, rows.Err()
}

func (source noteLinkContext) shortestWikilink(ctx context.Context, target NoteLinkTarget) (string, error) {
	if !wikiPath(target.Path) {
		return "", nil
	}
	stem := noteTitle(target.Path)
	if IsMarkdownName(path.Base(stem)) {
		// Omitting the outer .md here would name a different file.
		stem = target.Path
	}
	parts := strings.Split(stem, "/")
	candidates := make([]string, 0, len(parts)+2)
	for start := len(parts) - 1; start >= 0; start-- {
		candidates = append(candidates, strings.Join(parts[start:], "/"))
	}
	candidates = append(candidates, "/"+stem, "/"+target.Path)
	for _, candidate := range candidates {
		if strings.TrimSpace(candidate) != candidate {
			continue
		}
		lookup, _, _ := notemeta.SplitWikilink(candidate)
		result, err := source.wikiNote(ctx, lookup)
		if err != nil {
			return "", err
		}
		if result.Target != nil && result.Target.ID == target.ID {
			return candidate, nil
		}
	}
	return "", nil
}
