package httpapi

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"sync"

	"github.com/danielgtaylor/huma/v2"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/drive"
)

type workspaceSearchInput struct {
	Query string `query:"q" maxLength:"1024" doc:"Search query using each pillar's terms and filters. Start with drive:, notes:, calendar:, or contacts: to search only that pillar, especially when using a pillar-specific filter."`
	Limit int    `query:"limit" default:"5" minimum:"1" maximum:"5" doc:"Maximum number of results per pillar."`
}

type workspaceSearchResults struct {
	Calendar []calendarSearchHit   `json:"calendar" nullable:"false" maxItems:"5" doc:"Calendar series and exception matches in relevance order."`
	Contacts []contactSearchHit    `json:"contacts" nullable:"false" maxItems:"5" doc:"Contact matches in relevance order."`
	Drive    []drive.SearchHit     `json:"drive" nullable:"false" maxItems:"5" doc:"Drive matches in relevance order, with duplicates of returned Notes removed."`
	Notes    []drive.NoteSearchHit `json:"notes" nullable:"false" maxItems:"5" doc:"Registered Note matches in relevance order."`
}

type workspaceSearchOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         workspaceSearchResults
}

func registerWorkspaceSearch(api huma.API, deps Dependencies) {
	op := accountOperation("searchWorkspace", http.MethodGet, "/api/v1/search", "Search Drive, Notes, Calendar and Contacts in the authenticated Workspace", "Search")
	op.Description = "Returns up to five relevance-ranked matches per available pillar with plain-text excerpts and highlight spans. Use a leading drive:, notes:, calendar:, or contacts: prefix to select a pillar. Paginate with the dedicated pillar search endpoint."
	op.Errors = []int{http.StatusUnauthorized, http.StatusForbidden, http.StatusUnprocessableEntity, http.StatusServiceUnavailable}
	huma.Register(api, op, func(ctx context.Context, input *workspaceSearchInput) (*workspaceSearchOutput, error) {
		principal, err := requirePrincipal(ctx)
		if err != nil {
			return nil, err
		}
		out := &workspaceSearchOutput{
			CacheControl: "private, no-store",
			Body:         workspaceSearchResults{Drive: []drive.SearchHit{}, Notes: []drive.NoteSearchHit{}, Contacts: []contactSearchHit{}, Calendar: []calendarSearchHit{}},
		}
		query, pillar := workspaceSearchQuery(input.Query)
		if query == "" {
			return out, nil
		}

		var svc *drive.Service
		var store *db.Store
		if pillar != "contacts" && pillar != "calendar" {
			svc, _, err = driveRequest(ctx, deps)
			if err != nil && pillar != "" {
				return nil, err
			}
		}
		if pillar == "" || pillar == "contacts" || pillar == "calendar" {
			if pillar == "calendar" {
				store, _, err = calendarStore(ctx, deps)
			} else {
				_, store, err = contactsStore(ctx, deps)
			}
			if err != nil && (pillar != "" || svc == nil) {
				return nil, err
			}
		}
		var wg sync.WaitGroup
		var driveResults drive.SearchResults
		var noteResults drive.NoteSearchResults
		var contactsResults contactSearchResults
		var calendarResults calendarSearchResults
		var driveErr, noteErr, contactsErr, calendarErr error
		if svc != nil && (pillar == "" || pillar == "drive") {
			driveLimit := input.Limit
			if pillar == "" {
				// At most one Drive hit per returned Note can be removed.
				driveLimit += input.Limit
			}
			wg.Go(func() {
				driveResults, driveErr = svc.Search(ctx, principal.WorkspaceID, drive.SearchOptions{Query: query, Limit: driveLimit})
			})
		}
		if svc != nil && (pillar == "" || pillar == "notes") {
			wg.Go(func() {
				noteResults, noteErr = svc.SearchNotes(ctx, principal.WorkspaceID, drive.NoteSearchOptions{Query: query, Limit: input.Limit})
			})
		}
		if store != nil && (pillar == "" || pillar == "contacts") {
			wg.Go(func() {
				contactsResults, contactsErr = searchContacts(ctx, store, principal.WorkspaceID, contactSearchInput{
					Query: query, ContactPageInput: ContactPageInput{Limit: input.Limit},
				})
			})
		}
		if store != nil && (pillar == "" || pillar == "calendar") {
			wg.Go(func() {
				calendarResults, calendarErr = searchCalendar(ctx, store, principal.WorkspaceID, deps.Clock.Now(), calendarSearchInput{
					Query: query, Limit: input.Limit,
				})
			})
		}
		wg.Wait()
		if calendarErr != nil {
			return nil, calendarError(ctx, deps, calendarErr)
		}
		out.Body.Calendar = append(out.Body.Calendar, calendarResults.Items...)
		if contactsErr != nil {
			return nil, contactsErr
		}
		out.Body.Contacts = append(out.Body.Contacts, contactsResults.Items...)
		optionalDrive := pillar == "" && store != nil
		if driveErr != nil && !(optionalDrive && searchTemporarilyUnavailable(driveErr)) {
			return nil, mapDriveError(ctx, deps, driveErr)
		}
		if noteErr != nil && !(optionalDrive && searchTemporarilyUnavailable(noteErr)) {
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

func searchTemporarilyUnavailable(err error) bool {
	return errors.Is(err, drive.ErrUnavailable) || errors.Is(err, drive.ErrIndexing)
}

func workspaceSearchQuery(raw string) (query, pillar string) {
	query = strings.TrimSpace(raw)
	if prefix, term, ok := strings.Cut(query, ":"); ok {
		prefix = strings.ToLower(prefix)
		switch prefix {
		case "drive", "notes", "calendar", "contacts":
			return strings.TrimSpace(term), prefix
		}
	}
	return query, ""
}
