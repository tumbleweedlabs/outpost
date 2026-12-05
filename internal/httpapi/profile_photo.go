package httpapi

import (
	"context"
	"errors"
	"mime"
	"net/http"
	"strings"

	"github.com/danielgtaylor/huma/v2"
	"github.com/tumbleweedlabs/outpost/internal/auth"
)

const (
	myPhotoPath = "/api/v1/me/photo"
	// maxProfilePhotoBytes is the largest photo a User may upload: 1 MiB.
	maxProfilePhotoBytes = 1 << 20
)

type getMyPhotoInput struct {
	IfNoneMatch string `header:"If-None-Match" doc:"Answer 304 with no body when the photo still has this ETag."`
	Version     string `query:"v" doc:"Optional photo_etag from the profile. The server ignores it: it only gives each photo its own URL."`
}

type myPhotoOutput struct {
	Status       int
	ContentType  string `header:"Content-Type"`
	ETag         string `header:"ETag"`
	CacheControl string `header:"Cache-Control"`
	NoSniff      string `header:"X-Content-Type-Options"`
	CrossOrigin  string `header:"Cross-Origin-Resource-Policy"`
	Disposition  string `header:"Content-Disposition"`
	CSP          string `header:"Content-Security-Policy"`
	Body         []byte
}

type putMyPhotoInput struct {
	ContentType string `header:"Content-Type" doc:"image/jpeg or image/png. It must name the format the bytes are in."`
	RawBody     []byte `contentType:"image/jpeg"`
}

// registerProfilePhoto lets a User read, replace and remove their own profile
// photo. No route serves another User's photo.
func registerProfilePhoto(api huma.API, deps Dependencies) {
	binary := &huma.MediaType{Schema: &huma.Schema{Type: huma.TypeString, Format: "binary"}}
	header := func(description string) *huma.Header {
		return &huma.Header{Schema: &huma.Schema{Type: huma.TypeString}, Description: description}
	}
	etagHeader := header("Strong validator for this photo. The profile's photo_etag is the same value without the quotes.")
	cacheHeader := header("private, no-cache: only the User's own browser keeps the photo, and it revalidates before reuse.")

	getOp := accountOperation("getMyPhoto", http.MethodGet, myPhotoPath, "Get the authenticated User's profile photo", "Me")
	getOp.Description = "Returns the photo as it was uploaded. Answers 404 when no photo is set: read photo_etag on the profile first to know whether one exists."
	getOp.Errors = []int{http.StatusUnauthorized, http.StatusNotFound}
	getOp.Responses = map[string]*huma.Response{
		"200": {
			Description: "The profile photo, with a strong ETag and Cache-Control: private, no-cache.",
			Content:     map[string]*huma.MediaType{"image/jpeg": binary, "image/png": binary},
		},
		"304": {
			Description: "The photo still matches If-None-Match.",
			Headers:     map[string]*huma.Header{"ETag": etagHeader, "Cache-Control": cacheHeader},
		},
	}
	huma.Register(api, getOp, func(ctx context.Context, in *getMyPhotoInput) (*myPhotoOutput, error) {
		svc, p, err := accountService(ctx, deps)
		if err != nil {
			return nil, err
		}
		photo, err := svc.ProfilePhoto(ctx, p.UserID)
		if errors.Is(err, auth.ErrNotFound) {
			return nil, NewProblem(http.StatusNotFound, "not_found", "No profile photo is set").WithHeader("Cache-Control", "private, no-store")
		}
		if err != nil {
			return nil, mapAuthError(ctx, deps.Logger, err)
		}
		out := &myPhotoOutput{ETag: `"` + photo.ETag + `"`, CacheControl: "private, no-cache"}
		if ifNoneMatch(in.IfNoneMatch, photo.ETag) {
			out.Status = http.StatusNotModified
			return out, nil
		}
		out.Status = http.StatusOK
		out.ContentType = photo.ContentType
		out.NoSniff = "nosniff"
		out.CrossOrigin = "same-origin"
		out.Disposition = "inline"
		out.CSP = "default-src 'none'; sandbox"
		out.Body = photo.Data
		return out, nil
	})

	putOp := accountOperation("putMyPhoto", http.MethodPut, myPhotoPath, "Set or replace the authenticated User's profile photo", "Me")
	putOp.Description = "The request body is the photo itself: a square JPEG or PNG of at most 512 pixels per side and 1 MiB, with a Content-Type that names its format. The client crops and scales the photo before upload, and the server stores the bytes as sent. Returns the updated profile with the new photo_etag."
	putOp.MaxBodyBytes = maxProfilePhotoBytes
	putOp.RequestBody = &huma.RequestBody{
		Description: "The photo bytes.",
		Required:    true,
		Content:     map[string]*huma.MediaType{"image/jpeg": binary, "image/png": binary},
	}
	putOp.Errors = []int{http.StatusBadRequest, http.StatusUnauthorized, http.StatusRequestEntityTooLarge, http.StatusUnprocessableEntity}
	huma.Register(api, putOp, func(ctx context.Context, in *putMyPhotoInput) (*getMeOutput, error) {
		svc, p, err := accountService(ctx, deps)
		if err != nil {
			return nil, err
		}
		contentType, _, err := mime.ParseMediaType(in.ContentType)
		if err != nil {
			contentType = ""
		}
		etag, err := svc.SetProfilePhoto(ctx, p, contentType, in.RawBody)
		if err != nil {
			return nil, mapProfilePhotoError(ctx, deps, err)
		}
		user, err := svc.GetUser(ctx, p.UserID)
		if err != nil {
			return nil, mapAuthError(ctx, deps.Logger, err)
		}
		profile := toUserProfile(*user, svc.StepUpExpiresAt(p))
		profile.PhotoETag = etag
		return &getMeOutput{Body: profile}, nil
	})

	deleteOp := accountOperation("deleteMyPhoto", http.MethodDelete, myPhotoPath, "Remove the authenticated User's profile photo", "Me")
	deleteOp.Description = "Removes the photo. Succeeds when no photo is set."
	deleteOp.DefaultStatus = http.StatusNoContent
	deleteOp.Errors = []int{http.StatusUnauthorized}
	huma.Register(api, deleteOp, func(ctx context.Context, _ *struct{}) (*struct{}, error) {
		svc, p, err := accountService(ctx, deps)
		if err != nil {
			return nil, err
		}
		if err := svc.DeleteProfilePhoto(ctx, p); err != nil {
			return nil, mapAuthError(ctx, deps.Logger, err)
		}
		return nil, nil
	})
}

func mapProfilePhotoError(ctx context.Context, deps Dependencies, err error) error {
	if errors.Is(err, auth.ErrInvalidProfilePhoto) {
		return NewProblem(http.StatusUnprocessableEntity, "invalid_profile_photo", "Choose a square JPEG or PNG photo up to 512 pixels per side and 1 MiB")
	}
	return mapAuthError(ctx, deps.Logger, err)
}

// ifNoneMatch reports whether an If-None-Match header names the current tag.
// The comparison is weak, as RFC 9110 asks for this header, so W/ is ignored.
func ifNoneMatch(header, tag string) bool {
	if strings.TrimSpace(header) == "*" {
		return true
	}
	// A tag cannot hold a quote, so the tags of a list are every second
	// piece between quotes. Commas inside a tag are part of that tag.
	pieces := strings.Split(header, `"`)
	for i := 1; i < len(pieces); i += 2 {
		if pieces[i] == tag {
			return true
		}
	}
	return false
}
