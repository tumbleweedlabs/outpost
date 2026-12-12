package syncconn

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"errors"
	"fmt"
	"strings"

	"github.com/tumbleweedlabs/outpost/internal/contacts"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/providersync"
)

const googleRepairScanBatch = 64

// GoogleCardDAVRepairReport summarizes how many Google-mirrored Contact and
// Contact Group cards were rewritten by RepairGoogleCardDAVUIDs.
type GoogleCardDAVRepairReport struct {
	ContactsRepaired int
	GroupsRepaired   int
}

func googleCardETag(data string) string {
	sum := sha256.Sum256([]byte(data))
	return `"` + hex.EncodeToString(sum[:16]) + `"`
}

func rebuildGoogleGroupCard(group sqlcgen.ContactGroup, resourceName string, rawUIDByNormUID map[string]string) (providersync.GoogleContactGroup, providersync.Object, []string, bool) {
	var members []string
	var memberNormUIDs []string
	for _, prop := range contacts.Properties(group.Card) {
		if prop.Name != "X-ADDRESSBOOKSERVER-MEMBER" && prop.Name != "MEMBER" {
			continue
		}
		norm := contacts.NormalizeUID(prop.Value)
		if strings.TrimSpace(norm) == "" {
			continue
		}
		memberNormUIDs = append(memberNormUIDs, norm)
		if personRaw, ok := rawUIDByNormUID[norm]; ok && strings.TrimSpace(personRaw) != "" {
			members = append(members, personRaw)
		} else {
			members = append(members, prop.Value)
		}
	}
	var clientData []providersync.GoogleClientData
	if rawUID := contacts.CardRawUID(group.Card); rawUID != "" {
		clientData = []providersync.GoogleClientData{{Key: providersync.GoogleUIDKey, Value: rawUID}}
	}
	gcg := providersync.GoogleContactGroup{
		ResourceName: resourceName,
		Name:         group.Name,
		ClientData:   clientData,
	}
	rebuilt := providersync.GoogleGroupCard("", gcg, members)
	if rebuilt.Data == group.Card {
		return gcg, rebuilt, memberNormUIDs, false
	}
	return gcg, rebuilt, memberNormUIDs, true
}

// RepairGoogleCardDAVUIDs idempotently repairs legacy CardDAV UIDs and Apple
// group member references in Google-mirrored Address Books:
//
//  1. Google-mirrored person cards (carrying X-GOOGLE-RESOURCE:people/...) whose
//     raw UID is "urn:uuid:<valid-uuid>" or legacy "cnt_<valid-uuid>" are
//     rewritten to bare "UID:<uuid>" via ReplaceContactTx with OriginRepair().
//  2. Google-mirrored group cards (carrying X-GOOGLE-RESOURCE:contactGroups/...)
//     are rebuilt cleanly via providersync.GoogleGroupCard using each member's
//     post-repair raw person-card UID (preserving exact casing) and persisted
//     via UpdateContactGroupTx with OriginRepair().
//  3. Matching pre-upgrade dav_cards ETags are updated atomically in the same
//     transaction so subsequent edits and polls stay aligned without false Sync
//     Conflicts.
//
// Generic CardDAV mirrors and local Address Books are untouched.
func (s *Service) RepairGoogleCardDAVUIDs(ctx context.Context) (GoogleCardDAVRepairReport, error) {
	var report GoogleCardDAVRepairReport
	collections, err := s.store.Queries().ListGoogleContactCollections(ctx)
	if err != nil {
		return report, err
	}
	var errs []error
	for _, collection := range collections {
		if !collection.AddressBookID.Valid {
			continue
		}
		needsWrite, err := s.googleCollectionNeedsCardDAVRepair(ctx, collection)
		if err != nil {
			errs = append(errs, fmt.Errorf("collection %s: %w", collection.ID, err))
			continue
		}
		if !needsWrite {
			continue
		}
		var bookReport GoogleCardDAVRepairReport
		if err := s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			var err error
			bookReport, err = s.repairGoogleCollectionCardDAVTx(ctx, q, collection)
			return err
		}); err != nil {
			errs = append(errs, fmt.Errorf("collection %s: %w", collection.ID, err))
			continue
		}
		report.ContactsRepaired += bookReport.ContactsRepaired
		report.GroupsRepaired += bookReport.GroupsRepaired
	}
	return report, errors.Join(errs...)
}

func (s *Service) googleCollectionNeedsCardDAVRepair(ctx context.Context, collection sqlcgen.DavCollection) (bool, error) {
	q := s.store.Queries()
	bookID := collection.AddressBookID.String
	rawUIDByNormUID := make(map[string]string)

	afterID := ""
	for {
		rows, err := q.ListAddressBookContactsPage(ctx, sqlcgen.ListAddressBookContactsPageParams{
			WorkspaceID:   collection.WorkspaceID,
			AddressBookID: bookID,
			AfterID:       afterID,
			PageLimit:     googleRepairScanBatch,
		})
		if err != nil {
			return false, err
		}
		for _, row := range rows {
			card := row.Card
			if strings.HasPrefix(providersync.GoogleCardResource(card), "people/") {
				if _, ok := contacts.RepairPersonCardUID(card); ok {
					return true, nil
				}
			}
			raw := contacts.CardRawUID(card)
			if raw == "" {
				raw = row.Uid
			}
			rawUIDByNormUID[contacts.NormalizeUID(row.Uid)] = raw
			afterID = row.ID
		}
		if len(rows) < googleRepairScanBatch {
			break
		}
	}

	afterID = ""
	for {
		groups, err := q.ListAddressBookContactGroupsPage(ctx, sqlcgen.ListAddressBookContactGroupsPageParams{
			WorkspaceID:   collection.WorkspaceID,
			AddressBookID: bookID,
			AfterID:       afterID,
			PageLimit:     googleRepairScanBatch,
		})
		if err != nil {
			return false, err
		}
		for _, group := range groups {
			res := providersync.GoogleCardResource(group.Card)
			if strings.HasPrefix(res, "contactGroups/") {
				if _, _, _, ok := rebuildGoogleGroupCard(group, res, rawUIDByNormUID); ok {
					return true, nil
				}
			}
			afterID = group.ID
		}
		if len(groups) < googleRepairScanBatch {
			break
		}
	}
	return false, nil
}

func (s *Service) repairGoogleCollectionCardDAVTx(ctx context.Context, q *sqlcgen.Queries, collection sqlcgen.DavCollection) (GoogleCardDAVRepairReport, error) {
	var report GoogleCardDAVRepairReport
	origin := contacts.OriginRepair()
	bookID := collection.AddressBookID.String
	rawUIDByNormUID := make(map[string]string)

	// Pass 1: repair Google-mirrored person cards first so Pass 2 resolves
	// every member against its post-repair raw UID.
	afterID := ""
	for {
		rows, err := q.ListAddressBookContactsPage(ctx, sqlcgen.ListAddressBookContactsPageParams{
			WorkspaceID:   collection.WorkspaceID,
			AddressBookID: bookID,
			AfterID:       afterID,
			PageLimit:     googleRepairScanBatch,
		})
		if err != nil {
			return report, err
		}
		for _, row := range rows {
			res := providersync.GoogleCardResource(row.Card)
			if strings.HasPrefix(res, "people/") {
				if repaired, ok := contacts.RepairPersonCardUID(row.Card); ok {
					oldCard := row.Card
					updated, err := s.contacts.ReplaceContactTx(ctx, q, origin, row, repaired)
					if err != nil {
						return report, err
					}
					if err := s.updateGoogleRepairedContactDAVCardTx(ctx, q, collection.ID, row.ID, res, oldCard, repaired); err != nil {
						return report, err
					}
					row = updated
					report.ContactsRepaired++
				}
			}
			raw := contacts.CardRawUID(row.Card)
			if raw == "" {
				raw = row.Uid
			}
			rawUIDByNormUID[contacts.NormalizeUID(row.Uid)] = raw
			afterID = row.ID
		}
		if len(rows) < googleRepairScanBatch {
			break
		}
	}

	// Pass 2: rebuild Google-mirrored group cards cleanly via GoogleGroupCard.
	peopleIndex, err := storedGooglePeople(ctx, q, collection.ID)
	if err != nil {
		return report, err
	}
	afterID = ""
	for {
		groups, err := q.ListAddressBookContactGroupsPage(ctx, sqlcgen.ListAddressBookContactGroupsPageParams{
			WorkspaceID:   collection.WorkspaceID,
			AddressBookID: bookID,
			AfterID:       afterID,
			PageLimit:     googleRepairScanBatch,
		})
		if err != nil {
			return report, err
		}
		for _, group := range groups {
			res := providersync.GoogleCardResource(group.Card)
			if !strings.HasPrefix(res, "contactGroups/") {
				afterID = group.ID
				continue
			}
			if gcg, rebuilt, memberNormUIDs, ok := rebuildGoogleGroupCard(group, res, rawUIDByNormUID); ok {
				if _, err := s.contacts.UpdateContactGroupTx(ctx, q, origin, group, group.Name, rebuilt.Data, nil, nil); err != nil {
					return report, err
				}
				if err := updateGoogleRepairedGroupDAVCardTx(ctx, q, collection.ID, group.ID, gcg, peopleIndex, memberNormUIDs, rebuilt.ETag); err != nil {
					return report, err
				}
				report.GroupsRepaired++
			}
			afterID = group.ID
		}
		if len(groups) < googleRepairScanBatch {
			break
		}
	}
	return report, nil
}

func (s *Service) updateGoogleRepairedContactDAVCardTx(ctx context.Context, q *sqlcgen.Queries, collectionID, contactID, resourceName, oldCard, newCard string) error {
	davCard, err := q.GetDAVCardForItem(ctx, sqlcgen.GetDAVCardForItemParams{
		CollectionID: collectionID,
		Kind:         ItemContact,
		ItemID:       sql.NullString{String: contactID, Valid: true},
	})
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	stored, err := storedGooglePerson(ctx, q, collectionID, resourceName)
	if err != nil {
		// Match storedGooglePeople resilience: a corrupt cached JSON row should
		// not abort startup repair; fall back to comparing the pre-repair card.
		s.logger.WarnContext(ctx, "CardDAV UID repair: unreadable cached Google contact JSON; falling back to card ETag",
			"collection_id", collectionID,
			"resource_name", resourceName,
			"error", err,
		)
		stored = nil
	}
	var wantOldETag, newETag string
	if stored != nil {
		wantOldETag = providersync.LegacyGoogleContactETag(*stored)
		newETag = providersync.GoogleContactCard("", *stored).ETag
	} else {
		wantOldETag = googleCardETag(oldCard)
		newETag = googleCardETag(newCard)
	}
	if davCard.Etag != wantOldETag || newETag == "" || newETag == davCard.Etag {
		return nil
	}
	return q.UpsertDAVCard(ctx, sqlcgen.UpsertDAVCardParams{
		CollectionID: davCard.CollectionID,
		Href:         davCard.Href,
		Etag:         newETag,
		Kind:         davCard.Kind,
		ContactID:    davCard.ContactID,
		GroupID:      davCard.GroupID,
	})
}

func updateGoogleRepairedGroupDAVCardTx(ctx context.Context, q *sqlcgen.Queries, collectionID, groupID string,
	gcg providersync.GoogleContactGroup, peopleIndex googlePeopleIndex, memberNormUIDs []string, newETag string) error {
	davCard, err := q.GetDAVCardForItem(ctx, sqlcgen.GetDAVCardForItemParams{
		CollectionID: collectionID,
		Kind:         ItemGroup,
		ItemID:       sql.NullString{String: groupID, Valid: true},
	})
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	// Only swap dav_cards.etag when every member resolves to a followed Google
	// contact in google_contacts AND the stored ETag matches LegacyGoogleGroupETag
	// verbatim. That guarantees newETag matches what GoogleGroupCard computes on
	// sync/push; otherwise keep the existing ETag so LegacyGoogleGroupETag stays
	// valid and no false Sync Conflict is introduced.
	legacyMembers := make([]string, 0, len(memberNormUIDs))
	seenResources := make(map[string]bool, len(memberNormUIDs))
	for _, normUID := range memberNormUIDs {
		res, ok := peopleIndex.resource[normUID]
		if !ok {
			return nil
		}
		if seenResources[res] {
			continue
		}
		seenResources[res] = true
		if legacyUID, ok := peopleIndex.legacyUID[res]; ok {
			legacyMembers = append(legacyMembers, legacyUID)
		} else {
			return nil
		}
	}
	legacyETag := providersync.LegacyGoogleGroupETag(gcg, legacyMembers)
	if davCard.Etag != legacyETag || newETag == "" || newETag == davCard.Etag {
		return nil
	}
	return q.UpsertDAVCard(ctx, sqlcgen.UpsertDAVCardParams{
		CollectionID: davCard.CollectionID,
		Href:         davCard.Href,
		Etag:         newETag,
		Kind:         davCard.Kind,
		ContactID:    davCard.ContactID,
		GroupID:      davCard.GroupID,
	})
}
