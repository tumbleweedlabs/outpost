package mail

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"strings"

	"github.com/tumbleweedlabs/outpost/internal/contacts"
	"github.com/tumbleweedlabs/outpost/internal/fts"
)

const (
	SenderPhotoSourceContact = "contact"
	SenderPhotoSourceBIMI    = "bimi"

	maxSenderPhotoBatch        = 100
	maxSenderPhotoAddressBytes = 320
	senderPhotoFTSChunkSize    = 25
)

var ErrInvalidSenderPhotoRequest = errors.New("invalid sender photo request")

// SenderPhoto is one resolved avatar image for a Mail list row.
// Contact photos apply workspace-wide by normalized email address; later
// message-scoped sources such as BIMI set MessageID so each message qualifies
// on its own.
type SenderPhoto struct {
	Email     string `json:"email" doc:"Normalized (trimmed, lowercased) sender email address."`
	Source    string `json:"source" enum:"contact,bimi" doc:"Where the image came from: contact for a saved Outpost Contact photo, or bimi for a verified brand logo."`
	PhotoURL  string `json:"photo_url" doc:"Same-origin URL for the sender's image."`
	ContactID string `json:"contact_id,omitempty" doc:"Matched Contact identifier when source is contact."`
	MessageID string `json:"message_id,omitempty" doc:"Matched message identifier when the image is scoped to a specific message."`
}

func normalizeSenderEmail(raw string) string {
	return strings.ToLower(strings.TrimSpace(raw))
}

func normalizeSenderPhotoAddresses(raw []string) ([]string, error) {
	if len(raw) > maxSenderPhotoBatch {
		return nil, fmt.Errorf("%w: at most %d addresses per lookup", ErrInvalidSenderPhotoRequest, maxSenderPhotoBatch)
	}
	seen := make(map[string]struct{}, len(raw))
	out := make([]string, 0, len(raw))
	for _, entry := range raw {
		norm := normalizeSenderEmail(entry)
		if norm == "" {
			continue
		}
		if len(norm) > maxSenderPhotoAddressBytes {
			return nil, fmt.Errorf("%w: sender address exceeds %d bytes", ErrInvalidSenderPhotoRequest, maxSenderPhotoAddressBytes)
		}
		if _, dup := seen[norm]; dup {
			continue
		}
		seen[norm] = struct{}{}
		out = append(out, norm)
	}
	return out, nil
}

type contactPhotoMatch struct {
	contactID    string
	photoVersion int64
}

// LookupSenderPhotos resolves Outpost Contact photos for a batch of sender
// email addresses within the caller's Workspace. Addresses are trimmed,
// lowercased and deduplicated. When several Contacts share an address, a
// Contact with an embedded photo wins, and ties break deterministically by
// lowest Contact ID.
func (s *Service) LookupSenderPhotos(ctx context.Context, workspaceID string, addresses []string) ([]SenderPhoto, error) {
	normalized, err := normalizeSenderPhotoAddresses(addresses)
	if err != nil {
		return nil, err
	}
	out := []SenderPhoto{}
	if len(normalized) == 0 {
		return out, nil
	}

	wsToken := fts.WorkspaceToken(workspaceID)
	matches := make(map[string]contactPhotoMatch, len(normalized))

	err = s.store.ReadTxSQL(ctx, func(ctx context.Context, tx *sql.Tx) error {
		for start := 0; start < len(normalized); start += senderPhotoFTSChunkSize {
			chunk := normalized[start:min(start+senderPhotoFTSChunkSize, len(normalized))]
			chunkSet := make(map[string]struct{}, len(chunk))
			phrases := make([]string, 0, len(chunk))
			for _, addr := range chunk {
				tokens := fts.Tokenize(addr)
				if len(tokens) == 0 {
					continue
				}
				chunkSet[addr] = struct{}{}
				phrases = append(phrases, `{emails} : ("`+strings.Join(tokens, `" + "`)+`")`)
			}
			if len(phrases) == 0 {
				continue
			}

			matchExpr := "ws_token : " + wsToken + " AND (" + strings.Join(phrases, " OR ") + ")"
			if err := lookupContactPhotosChunk(ctx, tx, workspaceID, matchExpr, chunkSet, matches); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil {
		return nil, err
	}

	for _, addr := range normalized {
		hit, ok := matches[addr]
		if !ok {
			continue
		}
		out = append(out, SenderPhoto{
			Email:     addr,
			Source:    SenderPhotoSourceContact,
			PhotoURL:  contacts.PhotoURL(hit.contactID, hit.photoVersion),
			ContactID: hit.contactID,
		})
	}
	return out, nil
}

func lookupContactPhotosChunk(
	ctx context.Context,
	tx *sql.Tx,
	workspaceID, matchExpr string,
	wanted map[string]struct{},
	matches map[string]contactPhotoMatch,
) error {
	rows, err := tx.QueryContext(ctx, `SELECT id, photo_version, emails
FROM (
	SELECT c.id AS id,
	       CASE WHEN c.card NOT GLOB '*[Pp][Hh][Oo][Tt][Oo]*' THEN 0
	            WHEN outpost_contact_has_embedded_photo(c.card) THEN c.version ELSE 0 END AS photo_version,
	       contacts_fts.emails AS emails
	FROM contacts_fts
	JOIN contacts_fts_entries e ON e.fts_rowid = contacts_fts.rowid
	JOIN contacts c ON c.id = e.contact_id AND c.id = contacts_fts.contact_id
	WHERE contacts_fts MATCH ?
	  AND c.workspace_id = ?
	  AND contacts_fts.emails <> ''
)
WHERE photo_version > 0
ORDER BY id ASC`, matchExpr, workspaceID)
	if err != nil {
		return fmt.Errorf("lookup sender contact photos: %w", err)
	}
	defer func() { _ = rows.Close() }()

	for rows.Next() {
		var id string
		var photoVersion int64
		var emails string
		if err := rows.Scan(&id, &photoVersion, &emails); err != nil {
			return err
		}
		if photoVersion <= 0 {
			continue
		}
		for candidate := range strings.SplitSeq(emails, "\n") {
			key := normalizeSenderEmail(candidate)
			if _, ok := wanted[key]; !ok {
				continue
			}
			if existing, taken := matches[key]; !taken || id < existing.contactID {
				matches[key] = contactPhotoMatch{contactID: id, photoVersion: photoVersion}
			}
		}
	}
	return rows.Err()
}
