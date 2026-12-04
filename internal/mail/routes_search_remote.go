package mail

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"unicode"
	"unicode/utf8"

	"github.com/danielgtaylor/huma/v2"
)

const mailSearchRemotePath = mailSearchPath + "/remote"

type searchMailRemoteInput struct {
	Body struct {
		Query    string `json:"q" minLength:"1" maxLength:"1024" doc:"The Email search to run on the mail servers, in the same syntax as GET /api/v1/mail/search. Words, quoted phrases, from:, to:, with:, is: (and -is:), before:, after:, account:, folder: and in: are sent to the server; has:attachment and excluded words, phrases and addresses (-word, -from:, -with:) are applied when the results are searched locally."`
		Timezone string `json:"timezone,omitempty" maxLength:"128" doc:"IANA time zone in which before: and after: dates are read. Defaults to UTC."`
	}
}

type searchMailRemoteOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         MailRemoteSearchResult
}

func registerSearchRemoteRoutes(deps RouteDeps) {
	huma.Register(deps.AuthedAPI, mailOperation(
		"searchMailRemote",
		http.MethodPost,
		mailSearchRemotePath,
		"Search the mail servers and copy older matching mail into the authenticated Workspace",
	), func(ctx context.Context, in *searchMailRemoteInput) (*searchMailRemoteOutput, error) {
		svc, principal, err := requireMailService(ctx, deps)
		if err != nil {
			return nil, err
		}
		result, err := svc.SearchRemote(ctx, principal.WorkspaceID, RemoteSearchParams{
			Query:    in.Body.Query,
			Timezone: in.Body.Timezone,
		})
		if errors.Is(err, ErrInvalidSearch) {
			return nil, newProblem(ctx, http.StatusUnprocessableEntity, "validation_failed", remoteSearchProblemDetail(err))
		}
		if err != nil {
			return nil, mapSearchError(ctx, deps, err)
		}
		return &searchMailRemoteOutput{CacheControl: privateNoStore, Body: result}, nil
	})
}

// remoteSearchProblemDetail is the reason a search cannot run on the server,
// as a sentence the Email screen shows as it is.
func remoteSearchProblemDetail(err error) string {
	reason := strings.TrimPrefix(err.Error(), ErrInvalidSearch.Error()+": ")
	r, size := utf8.DecodeRuneInString(reason)
	return string(unicode.ToUpper(r)) + reason[size:] + "."
}
