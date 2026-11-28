package httpapi

import (
	"context"
	"net/http"
	"strings"
	"sync"

	"github.com/danielgtaylor/huma/v2"

	"github.com/tumbleweedlabs/outpost/internal/drive"
)

type workspaceSearchInput struct {
	Query string `query:"q" maxLength:"1024" doc:"Search query using each pillar's terms and filters. Start with drive: or notes: to search only that pillar, especially when using a pillar-specific filter."`
	Limit int    `query:"limit" default:"5" minimum:"1" maximum:"5" doc:"Maximum number of results per pillar."`
}

type workspaceSearchResults struct {
	Drive []drive.SearchHit     `json:"drive" nullable:"false" maxItems:"5" doc:"Drive matches in relevance order, with duplicates of returned Notes removed."`
	Notes []drive.NoteSearchHit `json:"notes" nullable:"false" maxItems:"5" doc:"Registered Note matches in relevance order."`
}

type workspaceSearchOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         workspaceSearchResults
}

func registerWorkspaceSearch(api huma.API, deps Dependencies) {
	op := accountOperation("searchWorkspace", http.MethodGet, "/api/v1/search", "Search Drive and Notes in the authenticated Workspace", "Search")
	op.Description = "Returns up to five relevance-ranked matches per pillar with plain-text excerpts and highlight spans. Use a leading drive: or notes: prefix to select a pillar. Paginate with the dedicated Drive or Notes search endpoint."
	op.Errors = []int{http.StatusUnauthorized, http.StatusForbidden, http.StatusUnprocessableEntity, http.StatusServiceUnavailable}
	huma.Register(api, op, func(ctx context.Context, input *workspaceSearchInput) (*workspaceSearchOutput, error) {
		svc, principal, err := driveRequest(ctx, deps)
		if err != nil {
			return nil, err
		}
		out := &workspaceSearchOutput{
			CacheControl: "private, no-store",
			Body:         workspaceSearchResults{Drive: []drive.SearchHit{}, Notes: []drive.NoteSearchHit{}},
		}
		query, pillar := workspaceSearchQuery(input.Query)
		if query == "" {
			return out, nil
		}

		var wg sync.WaitGroup
		var driveResults drive.SearchResults
		var noteResults drive.NoteSearchResults
		var driveErr, noteErr error
		if pillar != "notes" {
			driveLimit := input.Limit
			if pillar == "" {
				// At most one Drive hit per returned Note can be removed.
				driveLimit += input.Limit
			}
			wg.Go(func() {
				driveResults, driveErr = svc.Search(ctx, principal.WorkspaceID, drive.SearchOptions{Query: query, Limit: driveLimit})
			})
		}
		if pillar != "drive" {
			wg.Go(func() {
				noteResults, noteErr = svc.SearchNotes(ctx, principal.WorkspaceID, drive.NoteSearchOptions{Query: query, Limit: input.Limit})
			})
		}
		wg.Wait()
		if driveErr != nil {
			return nil, mapDriveError(ctx, deps, driveErr)
		}
		if noteErr != nil {
			return nil, mapNoteError(ctx, deps, noteErr)
		}

		noteIDs := make(map[string]bool, len(noteResults.Items))
		for _, hit := range noteResults.Items {
			noteIDs[hit.ID] = true
		}
		out.Body.Notes = append(out.Body.Notes, noteResults.Items...)
		for _, hit := range driveResults.Items {
			if !noteIDs[hit.ID] {
				out.Body.Drive = append(out.Body.Drive, hit)
				if len(out.Body.Drive) == input.Limit {
					break
				}
			}
		}
		return out, nil
	})
}

func workspaceSearchQuery(raw string) (query, pillar string) {
	query = strings.TrimSpace(raw)
	if prefix, term, ok := strings.Cut(query, ":"); ok {
		prefix = strings.ToLower(prefix)
		switch prefix {
		case "drive", "notes":
			return strings.TrimSpace(term), prefix
		}
	}
	return query, ""
}
