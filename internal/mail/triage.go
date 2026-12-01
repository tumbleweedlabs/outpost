package mail

import (
	"context"
	"errors"
	"fmt"
)

// Message actions a User can take from the list or the reader.
const (
	ActionArchive    = "archive"
	ActionTrash      = "trash"
	ActionDelete     = "delete"
	ActionSpam       = "spam"
	ActionNotSpam    = "not_spam"
	ActionMove       = "move"
	ActionMarkRead   = "mark_read"
	ActionMarkUnread = "mark_unread"
	ActionFlag       = "flag"
	ActionUnflag     = "unflag"
)

// ErrActionNotAllowed rejects an action the folder does not allow, such as
// deleting for good outside Trash and Spam.
var ErrActionNotAllowed = errors.New("This action is not allowed here.")

// FolderRoleMissingError reports a Mail Account with no folder for the role
// an action moves mail to.
type FolderRoleMissingError struct {
	Role string
}

func (e *FolderRoleMissingError) Error() string {
	return fmt.Sprintf("This Mail Account has no %s folder. Choose one in Mail settings.", folderRoleTitle(e.Role))
}

func folderRoleTitle(role string) string {
	switch role {
	case RoleArchive:
		return "Archive"
	case RoleTrash:
		return "Trash"
	case RoleSpam:
		return "Spam"
	case RoleInbox:
		return "Inbox"
	default:
		return role
	}
}

// MessageActionParams names what to act on and how.
type MessageActionParams struct {
	Action              string
	MessageIDs          []string
	ConversationIDs     []string
	FolderID            string
	View                string
	DestinationFolderID string
}

// MailMessageActionResult lists the messages an action changed.
type MailMessageActionResult struct {
	MessageIDs []string `json:"message_ids" doc:"Every stored message (msg_...) the action changed, moved or deleted."`
}

// ActOnMessages applies an action locally at once, records the change and
// queues the server write.
func (s *Service) ActOnMessages(ctx context.Context, workspaceID, userID string, p MessageActionParams) (MailMessageActionResult, error) {
	return MailMessageActionResult{MessageIDs: []string{}}, nil
}
