package httpapi

import (
	"context"
	"net/http"
	"time"
	_ "time/tzdata" // Note templates also run on standalone hosts without a zoneinfo database.

	"github.com/danielgtaylor/huma/v2"

	"github.com/tumbleweedlabs/outpost/internal/drive"
)

type insertNoteTemplateInput struct {
	ID   string `path:"id" doc:"Note whose title is used in the expanded template."`
	Body struct {
		TemplateID string `json:"template_id" minLength:"1" maxLength:"64" doc:"Markdown template ID in the configured Templates folder."`
		TimeZone   string `json:"time_zone,omitempty" maxLength:"128" doc:"IANA time zone for template placeholders. Defaults to UTC."`
	}
}

type insertNoteTemplateOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         struct {
		Content string `json:"content" doc:"Expanded Markdown ready to insert into the editor."`
	}
}

func noteLocalTime(now time.Time, zone string) (time.Time, error) {
	if zone == "" {
		return now.UTC(), nil
	}
	location, err := time.LoadLocation(zone)
	if err != nil || zone == "Local" {
		return time.Time{}, NewProblem(http.StatusUnprocessableEntity, "invalid_time_zone", "Supply a valid IANA time zone.")
	}
	return now.In(location), nil
}

func registerInsertTemplate(api huma.API, deps Dependencies) {
	op := accountOperation("renderNoteTemplate", http.MethodPost, notesBasePath+"/{id}/template", "Expand a Markdown template for insertion without changing the Note", "Notes")
	op.Errors = append(op.Errors, http.StatusNotFound, http.StatusConflict, http.StatusRequestEntityTooLarge, http.StatusUnprocessableEntity, http.StatusServiceUnavailable)
	huma.Register(api, op, func(ctx context.Context, input *insertNoteTemplateInput) (*insertNoteTemplateOutput, error) {
		svc, p, err := driveRequest(ctx, deps)
		if err != nil {
			return nil, err
		}
		now, err := noteLocalTime(deps.Clock.Now(), input.Body.TimeZone)
		if err != nil {
			return nil, mapNoteError(ctx, deps, err)
		}
		settingsSvc, err := availableSettings(deps)
		if err != nil {
			return nil, err
		}
		prefs, err := settingsSvc.Preferences(ctx, p.WorkspaceID)
		if err != nil {
			return nil, mapSettingsError(ctx, deps.Logger, err)
		}
		content, err := svc.RenderNoteTemplate(ctx, p.WorkspaceID, input.ID, drive.NoteTemplate{
			ID: input.Body.TemplateID, FolderID: prefs.NotesTemplatesFolderID, At: now,
		})
		if err != nil {
			return nil, mapNoteError(ctx, deps, err)
		}
		result := &insertNoteTemplateOutput{CacheControl: "private, no-store"}
		result.Body.Content = content
		return result, nil
	})
}
