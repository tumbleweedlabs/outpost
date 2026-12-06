package mail

import (
	"context"
	"errors"
	"net/http"

	"github.com/danielgtaylor/huma/v2"
)

const mailSenderPhotosPath = "/api/v1/mail/sender-photos"

type lookupSenderPhotosInput struct {
	Body struct {
		Addresses []string `json:"addresses,omitempty" maxItems:"100" doc:"Sender email addresses to look up in the caller's Workspace Contacts."`
	}
}

type lookupSenderPhotosBody struct {
	Items []SenderPhoto `json:"items" nullable:"false" doc:"Resolved sender photos for the requested addresses. Unmatched addresses are omitted."`
}

type lookupSenderPhotosOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         lookupSenderPhotosBody
}

// registerSenderPhotoRoutes mounts batched sender avatar lookup for the Mail list.
func registerSenderPhotoRoutes(deps RouteDeps) {
	huma.Register(deps.AuthedAPI, mailOperation(
		"lookupMailSenderPhotos",
		http.MethodPost,
		mailSenderPhotosPath,
		"Look up avatar photos for a batch of email senders in the authenticated Workspace",
	), func(ctx context.Context, in *lookupSenderPhotosInput) (*lookupSenderPhotosOutput, error) {
		svc, principal, err := requireMailService(ctx, deps)
		if err != nil {
			return nil, err
		}
		items, err := svc.LookupSenderPhotos(ctx, principal.WorkspaceID, in.Body.Addresses)
		if errors.Is(err, ErrInvalidSenderPhotoRequest) {
			return nil, newProblem(ctx, http.StatusUnprocessableEntity, "validation_failed", err.Error())
		}
		if err != nil {
			return nil, mapMailError(ctx, deps.Logger, err)
		}
		return &lookupSenderPhotosOutput{
			CacheControl: privateNoStore,
			Body:         lookupSenderPhotosBody{Items: items},
		}, nil
	})
}
