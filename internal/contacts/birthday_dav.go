package contacts

import (
	"context"
	"database/sql"
	"strings"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/virtualdav"
)

const (
	birthdayDAVScanBatch = 64
	birthdayDAVDTStamp   = "20000101T000000Z"
)

// BirthdayDAVMember is one projected annual all-day VEVENT served from the
// virtual Birthdays CalDAV collection.
type BirthdayDAVMember struct {
	ContactID string
	Name      string
	UID       string
	Summary   string
	ICal      string
	ETag      string
}

// BirthdayDAVName returns the CalDAV member filename for a Contact's birthday.
func BirthdayDAVName(contactID string) string {
	return contactID + ".ics"
}

// BirthdayDAVUID returns the stable RFC 5545 UID for a Contact's birthday.
func BirthdayDAVUID(contactID string) string {
	return "outpost-birthday-" + contactID + "@outpost.local"
}

// ProjectBirthdayDAV projects a Contact's canonical vCard into an annual
// all-day VEVENT with a deterministic content-hash ETag. It returns (zero, false)
// when the Contact has no parseable BDAY.
func ProjectBirthdayDAV(contactID, firstName, lastName, organization, card string) (BirthdayDAVMember, bool) {
	year, month, day, ok := BirthdayDate(card)
	if !ok {
		return BirthdayDAVMember{}, false
	}
	start := time.Date(year, month, day, 0, 0, 0, 0, time.UTC)
	end := start.AddDate(0, 0, 1)
	summary := BirthdaySummary(firstName, lastName, organization, card)
	uid := BirthdayDAVUID(contactID)

	var out strings.Builder
	virtualdav.WriteICalLine(&out, "BEGIN:VCALENDAR")
	virtualdav.WriteICalLine(&out, "VERSION:2.0")
	virtualdav.WriteICalLine(&out, "PRODID:-//Outpost//Birthdays//EN")
	virtualdav.WriteICalLine(&out, "BEGIN:VEVENT")
	virtualdav.WriteICalLine(&out, "UID:"+uid)
	virtualdav.WriteICalLine(&out, "DTSTAMP:"+birthdayDAVDTStamp)
	virtualdav.WriteICalLine(&out, "DTSTART;VALUE=DATE:"+start.Format("20060102"))
	virtualdav.WriteICalLine(&out, "DTEND;VALUE=DATE:"+end.Format("20060102"))
	virtualdav.WriteICalLine(&out, "RRULE:FREQ=YEARLY")
	virtualdav.WriteICalLine(&out, "SUMMARY:"+virtualdav.EscapeICalText(summary))
	virtualdav.WriteICalLine(&out, "TRANSP:TRANSPARENT")
	virtualdav.WriteICalLine(&out, "CLASS:PRIVATE")
	virtualdav.WriteICalLine(&out, "END:VEVENT")
	virtualdav.WriteICalLine(&out, "END:VCALENDAR")

	raw := out.String()
	return BirthdayDAVMember{
		ContactID: contactID,
		Name:      BirthdayDAVName(contactID),
		UID:       uid,
		Summary:   summary,
		ICal:      raw,
		ETag:      virtualdav.ContentETag(raw),
	}, true
}

// BirthdayDAVMemberTx loads and projects one Contact's birthday VEVENT inside
// the caller's read transaction, returning sql.ErrNoRows when the member name
// is invalid, the Contact does not exist in workspaceID, or it has no usable BDAY.
func BirthdayDAVMemberTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, memberName string) (BirthdayDAVMember, error) {
	contactID, ok := strings.CutSuffix(memberName, ".ics")
	if !ok || !id.IsValid(id.PrefixContact, contactID) {
		return BirthdayDAVMember{}, sql.ErrNoRows
	}
	row, err := q.GetContact(ctx, sqlcgen.GetContactParams{
		WorkspaceID: workspaceID,
		ID:          contactID,
	})
	if err != nil {
		return BirthdayDAVMember{}, err
	}
	member, ok := ProjectBirthdayDAV(row.ID, row.FirstName, row.LastName, row.Organization, row.Card)
	if !ok {
		return BirthdayDAVMember{}, sql.ErrNoRows
	}
	return member, nil
}

// WalkBirthdayDAVMembersTx streams every active projected birthday VEVENT in
// workspaceID (ordered by Contact ID) inside the caller's read transaction,
// driving from virtual_dav_changes so Contacts without birthdays (and large
// embedded photos) are never scanned.
func WalkBirthdayDAVMembersTx(ctx context.Context, q *sqlcgen.Queries, workspaceID string, fn func(BirthdayDAVMember) error) error {
	afterID := ""
	for {
		rows, err := q.ListActiveVirtualDAVBirthdayContacts(ctx, sqlcgen.ListActiveVirtualDAVBirthdayContactsParams{
			WorkspaceID: workspaceID,
			Kind:        virtualdav.KindBirthdays,
			AfterID:     afterID,
			ScanLimit:   birthdayDAVScanBatch,
		})
		if err != nil {
			return err
		}
		for _, row := range rows {
			if member, ok := ProjectBirthdayDAV(row.ID, row.FirstName, row.LastName, row.Organization, row.Card); ok {
				if err := fn(member); err != nil {
					return err
				}
			}
			afterID = row.ID
		}
		if len(rows) < birthdayDAVScanBatch {
			return nil
		}
	}
}

// SyncBirthdayDAVTx reconciles one Contact's projected birthday entry (both
// the indexed contact_birthdays table and the virtual _birthdays CalDAV
// change log) inside the caller's write transaction. External callers that
// write Contacts directly (such as the seed tool) use this same helper as
// Contacts' write primitives.
func SyncBirthdayDAVTx(ctx context.Context, q *sqlcgen.Queries, row sqlcgen.Contact, deleted bool, now time.Time) error {
	nowStr := db.FormatTime(now.UTC())
	name := BirthdayDAVName(row.ID)
	if deleted {
		if err := q.DeleteContactBirthday(ctx, sqlcgen.DeleteContactBirthdayParams{
			WorkspaceID: row.WorkspaceID,
			ContactID:   row.ID,
		}); err != nil {
			return err
		}
		_, err := virtualdav.MarkDeletedTx(ctx, q, row.WorkspaceID, virtualdav.KindBirthdays, name, nowStr)
		return err
	}
	if err := syncContactBirthdayProjectionTx(ctx, q, row); err != nil {
		return err
	}
	member, ok := ProjectBirthdayDAV(row.ID, row.FirstName, row.LastName, row.Organization, row.Card)
	_, err := virtualdav.SyncMemberTx(ctx, q, row.WorkspaceID, virtualdav.KindBirthdays, name, member.ETag, ok, nowStr)
	return err
}

func syncContactBirthdayProjectionTx(ctx context.Context, q *sqlcgen.Queries, row sqlcgen.Contact) error {
	_, month, day, ok := BirthdayDate(row.Card)
	if !ok {
		return q.DeleteContactBirthday(ctx, sqlcgen.DeleteContactBirthdayParams{
			WorkspaceID: row.WorkspaceID,
			ContactID:   row.ID,
		})
	}
	return q.UpsertContactBirthday(ctx, sqlcgen.UpsertContactBirthdayParams{
		ContactID:   row.ID,
		WorkspaceID: row.WorkspaceID,
		BirthMonth:  int64(month),
		BirthDay:    int64(day),
		BirthMmdd:   int64(month)*100 + int64(day),
		Summary:     BirthdaySummary(row.FirstName, row.LastName, row.Organization, row.Card),
	})
}

// syncBirthdayDAVTx is the single shared virtual-DAV change-tracking helper
// invoked by every Contacts write primitive inside its WriteTx.
func (s *Service) syncBirthdayDAVTx(ctx context.Context, q *sqlcgen.Queries, row sqlcgen.Contact, deleted bool) error {
	return SyncBirthdayDAVTx(ctx, q, row, deleted, s.clock.Now())
}

func (s *Service) syncAddressBookBirthdaysDAVTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, bookID string) error {
	rows, err := q.ListAddressBookContacts(ctx, sqlcgen.ListAddressBookContactsParams{
		WorkspaceID:   workspaceID,
		AddressBookID: bookID,
	})
	if err != nil {
		return err
	}
	for _, row := range rows {
		if err := s.syncBirthdayDAVTx(ctx, q, row, false); err != nil {
			return err
		}
	}
	return nil
}

// BackfillBirthdaysDAV populates virtual_dav_collections and virtual_dav_changes
// for any Workspace that holds Contacts from before the virtual_dav migration.
// It is idempotent and exits with zero writes when already backfilled (or when
// running against an older schema before the virtual_dav migration).
func (s *Service) BackfillBirthdaysDAV(ctx context.Context) error {
	var tableCount int
	if err := s.store.Reader().QueryRowContext(ctx,
		`SELECT count(*) FROM sqlite_master WHERE type = 'table' AND name IN ('contacts', 'virtual_dav_collections')`,
	).Scan(&tableCount); err != nil {
		return err
	}
	if tableCount < 2 {
		return nil
	}
	workspaces, err := s.store.Queries().ListWorkspacesNeedingVirtualDAVBirthdaysBackfill(ctx, virtualdav.KindBirthdays)
	if err != nil || len(workspaces) == 0 {
		return err
	}
	return s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		pending, err := q.ListWorkspacesNeedingVirtualDAVBirthdaysBackfill(ctx, virtualdav.KindBirthdays)
		if err != nil {
			return err
		}
		now := db.FormatTime(s.clock.Now().UTC())
		for _, wsID := range pending {
			if _, err := virtualdav.EnsureCollectionTx(ctx, q, wsID, virtualdav.KindBirthdays, now); err != nil {
				return err
			}
			afterID := ""
			for {
				rows, err := q.ListBirthdaySourceCards(ctx, sqlcgen.ListBirthdaySourceCardsParams{
					WorkspaceID: wsID,
					AfterID:     afterID,
					ScanLimit:   birthdayDAVScanBatch,
				})
				if err != nil {
					return err
				}
				for _, row := range rows {
					if member, ok := ProjectBirthdayDAV(row.ID, row.FirstName, row.LastName, row.Organization, row.Card); ok {
						if _, err := virtualdav.UpsertMemberTx(ctx, q, wsID, virtualdav.KindBirthdays, member.Name, member.ETag, now); err != nil {
							return err
						}
					}
					afterID = row.ID
				}
				if len(rows) < birthdayDAVScanBatch {
					break
				}
			}
		}
		return nil
	})
}
