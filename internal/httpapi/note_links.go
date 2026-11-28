package httpapi

import (
	"context"
	"net/http"

	"github.com/danielgtaylor/huma/v2"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/drive"
)

type resolveWikilinkInput struct {
	ID     string `path:"id" doc:"Shared Drive/Notes item ID of the referring Note."`
	Target string `query:"target" required:"true" minLength:"1" maxLength:"4096" doc:"Wikilink text inside the brackets. May include a heading and display label."`
}

type wikilinkOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         drive.WikilinkResolution
}

type createWikilinkInput struct {
	ID   string `path:"id" doc:"Shared Drive/Notes item ID of the referring Note."`
	Body struct {
		Target string `json:"target" minLength:"1" maxLength:"4096" doc:"Wikilink text inside the brackets."`
	}
}

type wikilinkSuggestionsInput struct {
	ID string `path:"id" doc:"Shared Drive/Notes item ID of the referring Note."`
	Q  string `query:"q" maxLength:"4096" doc:"Filename, path, alias, or a Note target followed by a partial heading."`
}

type wikilinkSuggestionsOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         drive.WikilinkSuggestions
}

type relatedNotesOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         drive.RelatedNoteLinks
}

func registerNoteLinks(api huma.API, deps Dependencies) {
	related := accountOperation("getRelatedNoteLinks", http.MethodGet, notesBasePath+"/{id}/related", "Read linked backlinks and outgoing links for a Note", "Notes")
	related.Errors = append(related.Errors, http.StatusNotFound, http.StatusServiceUnavailable)
	huma.Register(api, related, func(ctx context.Context, input *getNoteInput) (*relatedNotesOutput, error) {
		svc, principal, err := driveRequest(ctx, deps)
		if err != nil {
			return nil, err
		}
		result, err := svc.RelatedNoteLinks(ctx, principal.WorkspaceID, input.ID)
		if err != nil {
			return nil, mapNoteError(ctx, deps, err)
		}
		return &relatedNotesOutput{CacheControl: "private, no-store", Body: result}, nil
	})

	resolve := accountOperation("resolveWikilink", http.MethodGet, notesBasePath+"/{id}/wikilink", "Resolve a wikilink from a registered Note", "Notes")
	resolve.Errors = append(resolve.Errors, http.StatusNotFound, http.StatusUnprocessableEntity, http.StatusServiceUnavailable)
	huma.Register(api, resolve, func(ctx context.Context, input *resolveWikilinkInput) (*wikilinkOutput, error) {
		svc, principal, err := driveRequest(ctx, deps)
		if err != nil {
			return nil, err
		}
		result, err := svc.ResolveWikilink(ctx, principal.WorkspaceID, input.ID, input.Target)
		if err != nil {
			return nil, mapNoteError(ctx, deps, err)
		}
		return &wikilinkOutput{CacheControl: "private, no-store", Body: result}, nil
	})

	suggest := accountOperation("suggestWikilinks", http.MethodGet, notesBasePath+"/{id}/wikilink-suggestions", "Suggest wikilink targets and headings", "Notes")
	suggest.Errors = append(suggest.Errors, http.StatusNotFound, http.StatusUnprocessableEntity, http.StatusServiceUnavailable)
	huma.Register(api, suggest, func(ctx context.Context, input *wikilinkSuggestionsInput) (*wikilinkSuggestionsOutput, error) {
		svc, principal, err := driveRequest(ctx, deps)
		if err != nil {
			return nil, err
		}
		result, err := svc.SuggestWikilinks(ctx, principal.WorkspaceID, input.ID, input.Q)
		if err != nil {
			return nil, mapNoteError(ctx, deps, err)
		}
		return &wikilinkSuggestionsOutput{CacheControl: "private, no-store", Body: result}, nil
	})

	create := accountOperation("createWikilinkNote", http.MethodPost, notesBasePath+"/{id}/wikilink", "Create the missing Note named by a wikilink", "Notes")
	create.DefaultStatus = http.StatusCreated
	create.Errors = append(create.Errors, http.StatusNotFound, http.StatusConflict, http.StatusUnprocessableEntity, http.StatusServiceUnavailable)
	huma.Register(api, create, func(ctx context.Context, input *createWikilinkInput) (*noteDocumentOutput, error) {
		svc, principal, err := driveRequest(ctx, deps)
		if err != nil {
			return nil, err
		}
		accounts, err := availableAuth(deps)
		if err != nil {
			return nil, err
		}
		doc, err := svc.CreateWikilinkNote(ctx, principal.WorkspaceID, input.ID, input.Body.Target,
			func(ctx context.Context, q *sqlcgen.Queries) error {
				return accounts.AuthorizeMutation(ctx, q, principal, false, false)
			})
		if err != nil {
			return nil, mapNoteError(ctx, deps, err)
		}
		return &noteDocumentOutput{CacheControl: "private, no-store", ETag: doc.ETag, Body: doc}, nil
	})
}
