package mail

import (
	"context"
	"errors"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/fts"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
)

var (
	// ErrInvalidSearch reports a search request the server cannot run.
	ErrInvalidSearch = errors.New("mail: invalid search")
	// ErrInvalidSearchCursor reports a cursor from another search or a corrupted one.
	ErrInvalidSearchCursor = errors.New("mail: invalid search cursor")
)

// SearchParams is one page of a mail search.
type SearchParams struct {
	Query    string
	Timezone string
	Cursor   string
	Limit    int
}

// MailSearchHit is one message that matched a mail search.
type MailSearchHit struct {
	MailMessageSummary
	FolderName       string               `json:"folder_name" doc:"Display name of the folder that holds the message."`
	FolderRole       string               `json:"folder_role" doc:"Role of that folder, such as inbox, trash or spam, or empty."`
	SubjectHighlight fts.HighlightedText  `json:"subject_highlight"`
	Excerpt          *fts.HighlightedText `json:"excerpt,omitempty" doc:"Matching text from the sender, recipients, attachment names or body."`
}

// MailSearchResults is a page of mail search hits.
type MailSearchResults struct {
	pagination.Page[MailSearchHit]
	TotalCount int `json:"total_count" doc:"Total matching messages in the authenticated Workspace."`
}

// Search finds messages in the Workspace. Placeholder: newest messages until the index lands.
func (s *Service) Search(ctx context.Context, workspaceID string, params SearchParams) (MailSearchResults, error) {
	result := MailSearchResults{Page: pagination.Page[MailSearchHit]{Items: []MailSearchHit{}}}
	if params.Query == "" {
		return result, nil
	}
	rows, err := s.store.Queries().ListMailMessages(ctx, sqlcgen.ListMailMessagesParams{
		WorkspaceID: workspaceID,
		ViewFilter:  "all_mail",
		PageSize:    int64(params.Limit),
	})
	if err != nil {
		return result, err
	}
	for _, row := range rows {
		summary := messageSummaryFromRow(row)
		result.Items = append(result.Items, MailSearchHit{
			MailMessageSummary: summary,
			SubjectHighlight:   fts.HighlightedText{Text: summary.Subject, Spans: []fts.HighlightSpan{}},
		})
	}
	result.TotalCount = len(result.Items)
	return result, nil
}
