package httpapi

import (
	"net/http"
	"reflect"
	"strconv"

	"github.com/danielgtaylor/huma/v2"
)

func documentDrivePreviewContent(api huma.API) {
	oas := api.OpenAPI()
	problem := oas.Components.Schemas.Schema(reflect.TypeFor[Problem](), true, "Problem")
	binary := &huma.MediaType{Schema: &huma.Schema{Type: huma.TypeString, Format: "binary"}}
	stringType := &huma.Schema{Type: huma.TypeString}
	header := func(description string) *huma.Header {
		return &huma.Header{Description: description, Schema: stringType}
	}
	contentHeaders := map[string]*huma.Header{
		"Accept-Ranges":                header("Bytes for range-addressable file content."),
		"Cache-Control":                header("Private, no-store."),
		"Content-Disposition":          header("Inline for safe previewable types; attachment for non-image SVG navigation and unsupported binaries."),
		"Content-Length":               {Description: "Size of the response body in bytes.", Schema: &huma.Schema{Type: huma.TypeInteger, Format: "int64"}},
		"Content-Security-Policy":      header("default-src 'none'; sandbox."),
		"Cross-Origin-Resource-Policy": header("same-origin."),
		"ETag":                         header("Strong validator for the live file version."),
		"X-Content-Type-Options":       header("nosniff."),
	}

	operation := func(id, method, summary string, params []*huma.Param, ok *huma.Response, errors ...int) *huma.Operation {
		op := &huma.Operation{
			OperationID: id, Method: method, Path: driveContentPath, Summary: summary, Tags: []string{"Drive"},
			Security: authenticatedSecurity, Parameters: params, Responses: map[string]*huma.Response{"200": ok},
		}
		for _, status := range errors {
			response := &huma.Response{Description: http.StatusText(status)}
			if method != http.MethodHead {
				response.Content = map[string]*huma.MediaType{ProblemContentType: {Schema: problem}}
			}
			op.Responses[strconv.Itoa(status)] = response
		}
		oas.AddOperation(op)
		return op
	}

	itemParam := &huma.Param{Name: "id", In: "path", Required: true, Schema: stringType}
	showHiddenParam := &huma.Param{
		Name: "show_hidden", In: "query", Schema: &huma.Schema{Type: huma.TypeBoolean},
		Description: "Allow reading an indexed hidden item when hidden files are enabled.",
	}
	ifNoneMatch := &huma.Param{Name: "If-None-Match", In: "header", Description: "Return 304 if the file ETag matches.", Schema: stringType}
	ifMatch := &huma.Param{Name: "If-Match", In: "header", Description: "Return 412 if the file ETag has changed.", Schema: stringType}
	version := &huma.Param{Name: "version", In: "query", Description: "Require this strong ETag on requests from native media players.", Schema: stringType}
	contentErrors := []int{401, 403, 404, 412, 500, 503}

	get := operation("getDriveItemContent", http.MethodGet, "Stream a Drive file for inline preview",
		[]*huma.Param{
			itemParam, showHiddenParam, version,
			{Name: "Range", In: "header", Description: "Byte ranges for bounded preview reads or media seeking.", Schema: stringType},
			{Name: "If-Range", In: "header", Description: "Resume a range if this strong ETag still matches. Otherwise return the full file.", Schema: stringType},
			ifNoneMatch, ifMatch,
		},
		&huma.Response{
			Description: "Live file bytes served with content-inspected safe media type and sandbox headers.",
			Headers:     contentHeaders,
			Content: map[string]*huma.MediaType{
				"application/octet-stream": binary,
				"application/pdf":          binary,
				"audio/*":                  binary,
				"image/*":                  binary,
				"text/plain":               binary,
				"video/*":                  binary,
			},
		}, append(contentErrors, 416)...)
	get.Responses["206"] = &huma.Response{
		Description: "Partial file content.",
		Headers: map[string]*huma.Header{
			"Content-Range":                header("Returned byte interval for a single range."),
			"Accept-Ranges":                contentHeaders["Accept-Ranges"],
			"Cache-Control":                contentHeaders["Cache-Control"],
			"Content-Disposition":          contentHeaders["Content-Disposition"],
			"Content-Length":               contentHeaders["Content-Length"],
			"Content-Security-Policy":      contentHeaders["Content-Security-Policy"],
			"Cross-Origin-Resource-Policy": contentHeaders["Cross-Origin-Resource-Policy"],
			"ETag":                         contentHeaders["ETag"],
			"X-Content-Type-Options":       contentHeaders["X-Content-Type-Options"],
		},
		Content: map[string]*huma.MediaType{
			"application/octet-stream": binary,
			"application/pdf":          binary,
			"audio/*":                  binary,
			"image/*":                  binary,
			"text/plain":               binary,
			"video/*":                  binary,
			"multipart/byteranges":     binary,
		},
	}
	get.Responses["304"] = &huma.Response{
		Description: "The file still matches the supplied ETag.",
		Headers:     map[string]*huma.Header{"ETag": contentHeaders["ETag"]},
	}
	get.Responses["416"].Headers = map[string]*huma.Header{
		"Content-Range": header("Total size in the form bytes */<size>."),
		"ETag":          contentHeaders["ETag"],
	}

	head := operation("headDriveItemContent", http.MethodHead, "Inspect inline preview content headers",
		[]*huma.Param{itemParam, showHiddenParam, version, ifNoneMatch, ifMatch},
		&huma.Response{Description: "Headers for the live file preview representation.", Headers: contentHeaders},
		contentErrors...)
	head.Responses["304"] = get.Responses["304"]
}
