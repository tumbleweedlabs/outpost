package httpapi

import (
	"context"
	"fmt"
	"net/http"

	"github.com/danielgtaylor/huma/v2"
	"github.com/tumbleweedlabs/outpost/internal/contacts"
)

type contactPhotoOutput struct {
	ContentType  string `header:"Content-Type"`
	CacheControl string `header:"Cache-Control"`
	NoSniff      string `header:"X-Content-Type-Options"`
	CrossOrigin  string `header:"Cross-Origin-Resource-Policy"`
	Disposition  string `header:"Content-Disposition"`
	CSP          string `header:"Content-Security-Policy"`
	Body         []byte
}

func registerContactPhoto(api huma.API, deps Dependencies) {
	op := contactsOperation("getContactPhoto", http.MethodGet, cardsPath+"/photo", "Get a Contact's embedded photo")
	binary := &huma.MediaType{Schema: &huma.Schema{Type: huma.TypeString, Format: "binary"}}
	op.Responses = map[string]*huma.Response{
		"200": {
			Description: "Embedded raster photo",
			Headers: map[string]*huma.Header{
				"Content-Disposition":     {Schema: &huma.Schema{Type: huma.TypeString}, Description: "Inline."},
				"Content-Security-Policy": {Schema: &huma.Schema{Type: huma.TypeString}, Description: "default-src 'none'; sandbox."},
			},
			Content: map[string]*huma.MediaType{
				"image/gif": binary, "image/jpeg": binary, "image/png": binary, "image/webp": binary,
			},
		},
	}
	huma.Register(api, op, func(ctx context.Context, in *ContactIDInput) (*contactPhotoOutput, error) {
		p, store, err := contactsStore(ctx, deps)
		if err != nil {
			return nil, err
		}
		row, err := getContact(ctx, store.Queries(), p.WorkspaceID, in.ID)
		if err != nil {
			return nil, err
		}
		data, mediaType := contacts.EmbeddedPhoto(row.Card)
		if data == nil {
			return nil, NewProblem(404, "not_found", "No supported embedded Contact photo").WithHeader("Cache-Control", "private, no-store")
		}
		return &contactPhotoOutput{
			ContentType: mediaType, CacheControl: "private, no-store", NoSniff: "nosniff",
			CrossOrigin: "same-origin", Disposition: "inline", CSP: "default-src 'none'; sandbox", Body: data,
		}, nil
	})
}

func contactPhotoURL(id string, version int64) string {
	if version == 0 {
		return ""
	}
	return fmt.Sprintf("/api/v1/contacts/%s/photo?v=%d", id, version)
}
