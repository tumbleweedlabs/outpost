package contacts

import (
	"context"
	"errors"
	"fmt"
	"strings"

	"github.com/google/uuid"

	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
)

// CardDAVUIDRepairMarkerKey is the instance_settings key tracking whether the
// one-time CardDAV UID and Apple group member startup repair is pending or
// done.
const CardDAVUIDRepairMarkerKey = "internal.contacts.carddav_uid_repair"

const repairScanBatch = 64

// CardDAVRepairReport summarizes how many local Contact and Contact Group cards
// were rewritten by RepairLocalCardDAVUIDs.
type CardDAVRepairReport struct {
	ContactsRepaired int
	GroupsRepaired   int
}

func isCanonicalUUID(value string) bool {
	if len(value) != 36 {
		return false
	}
	_, err := uuid.Parse(value)
	return err == nil
}

// repairableUUID returns the bare 36-character UUID to write when raw carries a
// legacy "urn:uuid:<uuid>" or "cnt_<uuid>" (including "urn:uuid:cnt_<uuid>")
// UUID spelling. Exact UUID casing is preserved. Already-bare UUIDs and
// non-UUID opaque UIDs return ("", false).
func repairableUUID(raw string) (string, bool) {
	bare, strippedURN := stripURNUUID(raw)
	if rest, ok := strings.CutPrefix(bare, "cnt_"); ok && isCanonicalUUID(rest) {
		return rest, true
	}
	if strippedURN && isCanonicalUUID(bare) {
		return bare, true
	}
	return "", false
}

// RepairPersonCardUID rewrites a person vCard's UID line from legacy
// "urn:uuid:<valid-uuid>" or "cnt_<valid-uuid>" to bare "<valid-uuid>",
// preserving exact UUID casing and every other vCard line verbatim. Any
// VALUE=uri parameter on the UID line is dropped so the bare UUID is not left
// typed as a URI. It returns (card, false) when the card already carries a bare
// UUID, carries a non-UUID opaque UID, or has no UID line.
func RepairPersonCardUID(card string) (string, bool) {
	raw := CardRawUID(card)
	target, ok := repairableUUID(raw)
	if !ok {
		return card, false
	}
	lines := physicalLines(card)
	var out strings.Builder
	out.Grow(len(card))
	replaced := false
	for _, line := range lines {
		head, _, kind, _ := property(line)
		if !replaced && kind == "UID" {
			lineEnding := "\n"
			if strings.HasSuffix(line, "\r\n") {
				lineEnding = "\r\n"
			}
			line = fold(stripValueURIParam(head)+":"+target, lineEnding)
			replaced = true
		}
		out.WriteString(line)
	}
	if !replaced {
		return card, false
	}
	rewritten := out.String()
	if rewritten == card {
		return card, false
	}
	return rewritten, true
}

func stripValueURIParam(head string) string {
	parts := splitParameters(head)
	if len(parts) <= 1 {
		return head
	}
	kept := parts[:1]
	for _, param := range parts[1:] {
		key, val, ok := strings.Cut(param, "=")
		if ok && strings.EqualFold(strings.TrimSpace(key), "VALUE") &&
			strings.EqualFold(strings.Trim(strings.TrimSpace(val), `"`), "uri") {
			continue
		}
		kept = append(kept, param)
	}
	return strings.Join(kept, ";")
}

func isAppleStyleGroupLines(lines []string) bool {
	hasAppleKind := false
	for _, line := range lines {
		_, _, kind, value := property(line)
		if kind == appleGroupKind && strings.EqualFold(value, "group") {
			hasAppleKind = true
			break
		}
	}
	return hasAppleKind && groupMemberKind(lines) == appleMember
}

// RepairAppleGroupCard rewrites X-ADDRESSBOOKSERVER-MEMBER lines in an
// Apple-style group card (X-ADDRESSBOOKSERVER-KIND:group) so every member
// reference matches "urn:uuid:<exact-member-raw-UID>", preserving exact raw
// person-card UID casing and never doubling "urn:uuid:". Unresolved members
// whose person card is absent from rawUIDByNormUID are preserved cleanly
// without being dropped. vCard 4.0 KIND:group cards are returned untouched.
func RepairAppleGroupCard(card string, rawUIDByNormUID map[string]string) (string, bool) {
	lines := physicalLines(card)
	if len(lines) == 0 || !isAppleStyleGroupLines(lines) {
		return card, false
	}
	var out strings.Builder
	out.Grow(len(card))
	changed := false
	for _, line := range lines {
		head, _, kind, value := property(line)
		if kind != appleMember {
			out.WriteString(line)
			continue
		}
		rawVal := unescape.Replace(value)
		norm := NormalizeUID(rawVal)
		if strings.TrimSpace(norm) == "" {
			out.WriteString(line)
			continue
		}
		var bare string
		if personRaw, ok := rawUIDByNormUID[norm]; ok && strings.TrimSpace(personRaw) != "" {
			bare, _ = stripURNUUID(personRaw)
		} else {
			bare, _ = stripURNUUID(rawVal)
		}
		wantEscaped := escape.Replace("urn:uuid:" + bare)
		if value == wantEscaped {
			out.WriteString(line)
			continue
		}
		lineEnding := "\n"
		if strings.HasSuffix(line, "\r\n") {
			lineEnding = "\r\n"
		}
		out.WriteString(fold(head+":"+wantEscaped, lineEnding))
		changed = true
	}
	if !changed {
		return card, false
	}
	return out.String(), true
}

// RepairLocalCardDAVUIDs idempotently repairs legacy CardDAV UIDs and Apple
// group member references in local Address Books (sync_connection_id IS NULL):
//
//  1. Person cards first: every non-DAV-PUT card (dav_name IS NULL) whose raw
//     UID is "urn:uuid:<valid-uuid>" or legacy "cnt_<valid-uuid>" is rewritten
//     to bare "UID:<uuid>" via ReplaceContactTx with OriginRepair().
//  2. Apple-style groups next: every local X-ADDRESSBOOKSERVER-KIND:group card
//     (including DAV-PUT group cards) whose X-ADDRESSBOOKSERVER-MEMBER lines do
//     not match "urn:uuid:<exact-member-raw-UID>" is rewritten via
//     UpdateContactGroupTx with OriginRepair() so group member references follow
//     the repaired person cards. Already-matching group cards are untouched.
//
// DAV-PUT person cards (dav_name IS NOT NULL), non-UUID opaque person UIDs,
// vCard 4.0 KIND:group cards, and synced Address Books are never modified.
func (s *Service) RepairLocalCardDAVUIDs(ctx context.Context) (CardDAVRepairReport, error) {
	var report CardDAVRepairReport
	books, err := s.store.Queries().ListLocalAddressBooksForRepair(ctx)
	if err != nil {
		return report, err
	}
	var errs []error
	for _, book := range books {
		needsWrite, err := s.localBookNeedsCardDAVRepair(ctx, book.WorkspaceID, book.ID)
		if err != nil {
			errs = append(errs, fmt.Errorf("address book %s: %w", book.ID, err))
			continue
		}
		if !needsWrite {
			continue
		}
		var bookReport CardDAVRepairReport
		if err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			var err error
			bookReport, err = s.repairLocalBookCardDAVTx(ctx, q, book.WorkspaceID, book.ID)
			return err
		}); err != nil {
			errs = append(errs, fmt.Errorf("address book %s: %w", book.ID, err))
			continue
		}
		report.ContactsRepaired += bookReport.ContactsRepaired
		report.GroupsRepaired += bookReport.GroupsRepaired
	}
	return report, errors.Join(errs...)
}

func (s *Service) localBookNeedsCardDAVRepair(ctx context.Context, workspaceID, bookID string) (bool, error) {
	q := s.store.Queries()
	rawUIDByNormUID := make(map[string]string)
	afterID := ""
	for {
		rows, err := q.ListAddressBookContactsPage(ctx, sqlcgen.ListAddressBookContactsPageParams{
			WorkspaceID:   workspaceID,
			AddressBookID: bookID,
			AfterID:       afterID,
			PageLimit:     repairScanBatch,
		})
		if err != nil {
			return false, err
		}
		for _, row := range rows {
			card := row.Card
			if !row.DavName.Valid {
				if _, ok := RepairPersonCardUID(card); ok {
					return true, nil
				}
			}
			raw := CardRawUID(card)
			if raw == "" {
				raw = row.Uid
			}
			rawUIDByNormUID[NormalizeUID(row.Uid)] = raw
			afterID = row.ID
		}
		if len(rows) < repairScanBatch {
			break
		}
	}
	afterID = ""
	for {
		groups, err := q.ListAddressBookContactGroupsPage(ctx, sqlcgen.ListAddressBookContactGroupsPageParams{
			WorkspaceID:   workspaceID,
			AddressBookID: bookID,
			AfterID:       afterID,
			PageLimit:     repairScanBatch,
		})
		if err != nil {
			return false, err
		}
		for _, group := range groups {
			if _, ok := RepairAppleGroupCard(group.Card, rawUIDByNormUID); ok {
				return true, nil
			}
			afterID = group.ID
		}
		if len(groups) < repairScanBatch {
			break
		}
	}
	return false, nil
}

func (s *Service) repairLocalBookCardDAVTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, bookID string) (CardDAVRepairReport, error) {
	var report CardDAVRepairReport
	origin := OriginRepair()
	rawUIDByNormUID := make(map[string]string)

	// Pass 1: repair eligible local non-DAV-PUT person cards first so Pass 2
	// resolves every member against its final post-repair raw UID.
	afterID := ""
	for {
		rows, err := q.ListAddressBookContactsPage(ctx, sqlcgen.ListAddressBookContactsPageParams{
			WorkspaceID:   workspaceID,
			AddressBookID: bookID,
			AfterID:       afterID,
			PageLimit:     repairScanBatch,
		})
		if err != nil {
			return report, err
		}
		for _, row := range rows {
			if !row.DavName.Valid {
				if repaired, ok := RepairPersonCardUID(row.Card); ok {
					updated, err := s.ReplaceContactTx(ctx, q, origin, row, repaired)
					if err != nil {
						return report, err
					}
					row = updated
					report.ContactsRepaired++
				}
			}
			raw := CardRawUID(row.Card)
			if raw == "" {
				raw = row.Uid
			}
			rawUIDByNormUID[NormalizeUID(row.Uid)] = raw
			afterID = row.ID
		}
		if len(rows) < repairScanBatch {
			break
		}
	}

	// Pass 2: repair Apple-style group member references against post-repair
	// raw person-card UIDs.
	afterID = ""
	for {
		groups, err := q.ListAddressBookContactGroupsPage(ctx, sqlcgen.ListAddressBookContactGroupsPageParams{
			WorkspaceID:   workspaceID,
			AddressBookID: bookID,
			AfterID:       afterID,
			PageLimit:     repairScanBatch,
		})
		if err != nil {
			return report, err
		}
		for _, group := range groups {
			if repaired, ok := RepairAppleGroupCard(group.Card, rawUIDByNormUID); ok {
				if _, err := s.UpdateContactGroupTx(ctx, q, origin, group, group.Name, repaired, nil, nil); err != nil {
					return report, err
				}
				report.GroupsRepaired++
			}
			afterID = group.ID
		}
		if len(groups) < repairScanBatch {
			break
		}
	}
	return report, nil
}
