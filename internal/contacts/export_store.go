package contacts

import (
	"context"
	"database/sql"
	"errors"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/httpx"
	"github.com/tumbleweedlabs/outpost/internal/id"
)

// ExportAddressBook streams every canonical Contact and Contact Group vCard in
// bookID to writeCard inside a single read snapshot.
func (s *Service) ExportAddressBook(ctx context.Context, workspaceID, bookID string, writeCard func(string) error) error {
	return s.store.ReadTxSQL(ctx, func(ctx context.Context, tx *sql.Tx) error {
		if err := CheckAddressBookTx(ctx, sqlcgen.New(tx), workspaceID, bookID); err != nil {
			return err
		}
		if err := writeCardRows(ctx, tx, writeCard, "SELECT card FROM contacts WHERE workspace_id = ? AND address_book_id = ? ORDER BY id", workspaceID, bookID); err != nil {
			return err
		}
		return writeCardRows(ctx, tx, writeCard, "SELECT card FROM contact_groups WHERE workspace_id = ? AND address_book_id = ? ORDER BY id", workspaceID, bookID)
	})
}

// ExportContactGroup streams a Contact Group vCard followed by its member
// Contact vCards to writeCard inside a single read snapshot.
func (s *Service) ExportContactGroup(ctx context.Context, workspaceID, groupID string, writeCard func(string) error) error {
	return s.store.ReadTxSQL(ctx, func(ctx context.Context, tx *sql.Tx) error {
		group, err := GetContactGroupTx(ctx, sqlcgen.New(tx), workspaceID, groupID)
		if err != nil {
			return err
		}
		if err := writeCard(group.Card); err != nil {
			return err
		}
		return writeCardRows(ctx, tx, writeCard, `
			SELECT c.card FROM contact_group_members m
			JOIN contacts c ON c.workspace_id = ? AND c.address_book_id = ? AND c.uid = m.member_uid
			WHERE m.group_id = ? ORDER BY c.id`, workspaceID, group.AddressBookID, group.ID)
	})
}

// ExportContact streams a single Contact's canonical vCard to writeCard.
func (s *Service) ExportContact(ctx context.Context, workspaceID, contactID string, writeCard func(string) error) error {
	return s.store.ReadTxSQL(ctx, func(ctx context.Context, tx *sql.Tx) error {
		person, err := GetContactTx(ctx, sqlcgen.New(tx), workspaceID, contactID)
		if err != nil {
			return err
		}
		return writeCard(person.Card)
	})
}

// ExportContactSelection verifies every selected Contact exists in workspaceID
// before streaming their canonical vCards to writeCard in selection order
// (deduplicated).
func (s *Service) ExportContactSelection(ctx context.Context, workspaceID string, contactIDs []string, writeCard func(string) error) error {
	return s.store.ReadTxSQL(ctx, func(ctx context.Context, tx *sql.Tx) error {
		seen := map[string]bool{}
		selected := make([]string, 0, len(contactIDs))
		for _, contactID := range contactIDs {
			if seen[contactID] {
				continue
			}
			if !id.IsValid(id.PrefixContact, contactID) {
				return httpx.NewProblem(404, "not_found", "Contact not found")
			}
			var exists int
			if err := tx.QueryRowContext(ctx, "SELECT 1 FROM contacts WHERE workspace_id = ? AND id = ?", workspaceID, contactID).Scan(&exists); err != nil {
				if errors.Is(err, sql.ErrNoRows) {
					return httpx.NewProblem(404, "not_found", "Contact not found")
				}
				return err
			}
			selected = append(selected, contactID)
			seen[contactID] = true
		}
		q := sqlcgen.New(tx)
		for _, contactID := range selected {
			person, err := GetContactTx(ctx, q, workspaceID, contactID)
			if err != nil {
				return err
			}
			if err := writeCard(person.Card); err != nil {
				return err
			}
		}
		return nil
	})
}

func writeCardRows(ctx context.Context, tx *sql.Tx, writeCard func(string) error, query string, args ...any) error {
	rows, err := tx.QueryContext(ctx, query, args...)
	if err != nil {
		return err
	}
	defer rows.Close()
	for rows.Next() {
		var card string
		if err := rows.Scan(&card); err != nil {
			return err
		}
		if err := writeCard(card); err != nil {
			return err
		}
	}
	return rows.Err()
}
