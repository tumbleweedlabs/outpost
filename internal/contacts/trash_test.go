package contacts_test

import (
	"context"
	"strings"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/contacts"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

func TestContactsTrashLifecycleGroupsSearchAndCascade(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	ctx := t.Context()
	wsID := h.principal.WorkspaceID
	userOrigin := contacts.OriginUser(h.principal.UserID)

	var book sqlcgen.AddressBook
	var ada, grace sqlcgen.Contact
	var familyGroup, oldGroup sqlcgen.ContactGroup
	err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		book, err = h.svc.CreateAddressBookTx(ctx, q, userOrigin, wsID, "", "Personal")
		if err != nil {
			return err
		}
		ada, err = h.svc.CreateContactTx(ctx, q, userOrigin, wsID, book.ID, contacts.Edit{
			FirstName:    strPtr("Ada"),
			LastName:     strPtr("Lovelace"),
			Organization: strPtr("Analytical Engines"),
			Details: []contacts.Detail{
				{Line: -1, Kind: "EMAIL", Label: "work", Value: "ada@example.test"},
				{Line: -1, Kind: "TEL", Label: "mobile", Value: "+1-555-0100"},
				{Line: -1, Kind: "NOTE", Value: "First programmer"},
			},
		})
		if err != nil {
			return err
		}
		grace, err = h.svc.CreateContactTx(ctx, q, userOrigin, wsID, book.ID, contacts.Edit{
			FirstName: strPtr("Grace"),
			LastName:  strPtr("Hopper"),
		})
		if err != nil {
			return err
		}
		familyGroup, err = h.svc.CreateContactGroupTx(ctx, q, userOrigin, wsID, book.ID, contacts.GroupCreate{Name: "Family"})
		if err != nil {
			return err
		}
		oldGroup, err = h.svc.CreateContactGroupTx(ctx, q, userOrigin, wsID, book.ID, contacts.GroupCreate{Name: "Temporary"})
		return err
	})
	if err != nil {
		t.Fatalf("seed contacts: %v", err)
	}

	// Add Ada to both Family and Temporary groups.
	if _, err := h.svc.EditContactGroup(ctx, h.principal, userOrigin, familyGroup.ID, contacts.GroupETag(familyGroup.ID, familyGroup.Version), contacts.GroupEdit{
		AddContactIDs: []string{ada.ID},
	}); err != nil {
		t.Fatalf("add Ada to Family: %v", err)
	}
	if _, err := h.svc.EditContactGroup(ctx, h.principal, userOrigin, oldGroup.ID, contacts.GroupETag(oldGroup.ID, oldGroup.Version), contacts.GroupEdit{
		AddContactIDs: []string{ada.ID},
	}); err != nil {
		t.Fatalf("add Ada to Temporary: %v", err)
	}

	// Delete Ada -> moves to Trash, removed from live list & live search, searchable via in:trash.
	h.outbox.reset()
	if err := h.svc.DeleteContact(ctx, h.principal, userOrigin, ada.ID, contacts.ContactETag(ada.ID, ada.Version)); err != nil {
		t.Fatalf("DeleteContact: %v", err)
	}

	trash, err := h.svc.ListTrash(ctx, wsID, "", 50)
	if err != nil {
		t.Fatalf("ListTrash: %v", err)
	}
	if len(trash.Items) != 1 || trash.Items[0].ID != ada.ID || trash.RetentionDays != contacts.TrashRetentionDays {
		t.Fatalf("unexpected trash list: %+v (retention=%d)", trash.Items, trash.RetentionDays)
	}

	detail, err := h.svc.GetTrashContact(ctx, wsID, ada.ID)
	if err != nil {
		t.Fatalf("GetTrashContact: %v", err)
	}
	if detail.DisplayName != "Ada Lovelace" || len(detail.Emails) != 1 || detail.Emails[0].Value != "ada@example.test" || len(detail.Groups) != 2 {
		t.Fatalf("unexpected trash detail: %+v", detail)
	}

	liveSearch, err := h.svc.Search(ctx, wsID, contacts.SearchParams{Query: "Ada", Limit: 20})
	if err != nil || len(liveSearch.Items) != 0 {
		t.Fatalf("expected trashed contact excluded from live search, got %+v err=%v", liveSearch.Items, err)
	}
	trashSearch, err := h.svc.Search(ctx, wsID, contacts.SearchParams{Query: "in:trash Ada", Limit: 20})
	if err != nil || len(trashSearch.Items) != 1 || trashSearch.Items[0].ID != ada.ID || !trashSearch.Items[0].Trashed {
		t.Fatalf("expected trashed Ada hit from in:trash search, got %+v err=%v", trashSearch.Items, err)
	}

	// in:trash search respects GroupID filtering against snapshotted former groups.
	trashGroupHit, err := h.svc.Search(ctx, wsID, contacts.SearchParams{Query: "in:trash Ada", GroupID: familyGroup.ID, Limit: 20})
	if err != nil || len(trashGroupHit.Items) != 1 || trashGroupHit.Items[0].ID != ada.ID {
		t.Fatalf("expected trashed Ada hit when filtering by Family group, got %+v err=%v", trashGroupHit.Items, err)
	}
	var otherGroup sqlcgen.ContactGroup
	if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		otherGroup, err = h.svc.CreateContactGroupTx(ctx, q, userOrigin, wsID, book.ID, contacts.GroupCreate{Name: "Unrelated"})
		return err
	}); err != nil {
		t.Fatalf("CreateContactGroupTx Unrelated: %v", err)
	}
	trashOtherGroup, err := h.svc.Search(ctx, wsID, contacts.SearchParams{Query: "in:trash Ada", GroupID: otherGroup.ID, Limit: 20})
	if err != nil || len(trashOtherGroup.Items) != 0 {
		t.Fatalf("expected no trashed Ada hit when filtering by Unrelated group, got %+v err=%v", trashOtherGroup.Items, err)
	}

	// Delete the Temporary group while Ada is in Trash; Restore should re-add Ada to Family and skip Temporary cleanly.
	freshOldGroup, err := h.svc.GetContactGroup(ctx, wsID, oldGroup.ID)
	if err != nil {
		t.Fatalf("GetContactGroup: %v", err)
	}
	if err := h.svc.DeleteContactGroup(ctx, h.principal, userOrigin, freshOldGroup.ID, contacts.GroupETag(freshOldGroup.ID, freshOldGroup.Version)); err != nil {
		t.Fatalf("DeleteContactGroup: %v", err)
	}

	h.outbox.reset()
	seqBeforeRestore, err := h.store.Queries().GetWorkspaceLatestSeq(ctx, wsID)
	if err != nil {
		t.Fatalf("GetWorkspaceLatestSeq: %v", err)
	}
	restored, err := h.svc.RestoreTrashContact(ctx, h.principal, userOrigin, ada.ID)
	if err != nil {
		t.Fatalf("RestoreTrashContact: %v", err)
	}
	if restored.ID != ada.ID {
		t.Fatalf("expected restored ID %s, got %s", ada.ID, restored.ID)
	}
	restoreChanges, err := h.store.Queries().ListWorkspaceChangesSince(ctx, sqlcgen.ListWorkspaceChangesSinceParams{
		WorkspaceID: wsID, Seq: seqBeforeRestore, Limit: 20,
	})
	if err != nil {
		t.Fatalf("ListWorkspaceChangesSince: %v", err)
	}
	sawTrashDelete := false
	for _, ch := range restoreChanges {
		if ch.ResourceType == "contact_trash" && ch.ResourceID == ada.ID && ch.Op == string(wsync.OpDelete) {
			sawTrashDelete = true
		}
	}
	if !sawTrashDelete {
		t.Fatalf("expected contact_trash delete change on restore, got %+v", restoreChanges)
	}
	// Verify outbox received both contact_upsert and group_upsert for Family.
	calls := h.outbox.snapshot()
	hasContactUpsert, hasGroupUpsert := false, false
	for _, c := range calls {
		if c.op == "contact_upsert" && c.resourceID == ada.ID {
			hasContactUpsert = true
		}
		if c.op == "group_upsert" && c.resourceID == familyGroup.ID {
			hasGroupUpsert = true
		}
	}
	if !hasContactUpsert || !hasGroupUpsert {
		t.Fatalf("expected contact_upsert and group_upsert on restore, got %+v", calls)
	}

	groupsAfter, err := h.svc.ListContactMemberships(ctx, wsID, restored.ID, "", 20)
	if err != nil {
		t.Fatalf("ListContactMemberships: %v", err)
	}
	if len(groupsAfter.Page.Items) != 1 || groupsAfter.Page.Items[0].ID != familyGroup.ID {
		t.Fatalf("expected Ada restored into Family group only, got %+v", groupsAfter.Page.Items)
	}

	// Bulk delete moves selected contacts to Trash; MergeContacts skips Trash for retired duplicates.
	var dup sqlcgen.Contact
	err = h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		dup, err = h.svc.CreateContactTx(ctx, q, userOrigin, wsID, book.ID, contacts.Edit{
			FirstName: strPtr("Grace"),
			LastName:  strPtr("Hopper"),
			Details:   []contacts.Detail{{Line: -1, Kind: "EMAIL", Value: "grace@navy.test"}},
		})
		return err
	})
	if err != nil {
		t.Fatalf("create dup: %v", err)
	}
	if _, err := h.svc.MergeContacts(ctx, h.principal, userOrigin, book.ID, contacts.MergeRequest{
		SurvivorID: grace.ID,
		Confirmed:  true,
		Contacts: []contacts.MergeSelection{
			{ID: grace.ID, IfMatch: contacts.ContactETag(grace.ID, grace.Version)},
			{ID: dup.ID, IfMatch: contacts.ContactETag(dup.ID, dup.Version)},
		},
	}); err != nil {
		t.Fatalf("MergeContacts: %v", err)
	}
	trashAfterMerge, err := h.svc.ListTrash(ctx, wsID, "", 50)
	if err != nil || len(trashAfterMerge.Items) != 0 {
		t.Fatalf("merged duplicates must skip Trash, got %+v err=%v", trashAfterMerge.Items, err)
	}

	// Bulk delete moves Ada to Trash; then deleting the parent Address Book cascades and purges Trash.
	freshAda, err := h.svc.GetContact(ctx, wsID, restored.ID)
	if err != nil {
		t.Fatalf("GetContact Ada: %v", err)
	}
	if _, err := h.svc.BulkAction(ctx, h.principal, userOrigin, book.ID, contacts.BulkActionRequest{
		Action:   "delete",
		Contacts: []contacts.BulkSelection{{ID: freshAda.ID, IfMatch: contacts.ContactETag(freshAda.ID, freshAda.Version)}},
	}); err != nil {
		t.Fatalf("BulkAction delete: %v", err)
	}
	trashAfterBulk, err := h.svc.ListTrash(ctx, wsID, "", 50)
	if err != nil || len(trashAfterBulk.Items) != 1 || trashAfterBulk.Items[0].ID != freshAda.ID {
		t.Fatalf("expected Ada in Trash after bulk delete, got %+v err=%v", trashAfterBulk.Items, err)
	}

	// Deleting parent Address Book purges its trashed contacts via ON DELETE CASCADE.
	if err := h.svc.DeleteAddressBook(ctx, h.principal, userOrigin, book.ID); err != nil {
		t.Fatalf("DeleteAddressBook: %v", err)
	}
	trashAfterBookDelete, err := h.svc.ListTrash(ctx, wsID, "", 50)
	if err != nil || len(trashAfterBookDelete.Items) != 0 {
		t.Fatalf("expected trashed contacts purged when parent Address Book deleted, got %+v err=%v", trashAfterBookDelete.Items, err)
	}
}

func TestContactsTrashProviderMirrorPermanentDeleteAndEmpty(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	ctx := t.Context()
	wsID := h.principal.WorkspaceID
	userOrigin := contacts.OriginUser(h.principal.UserID)

	var book sqlcgen.AddressBook
	var c1, c2, mirrored sqlcgen.Contact
	err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		book, err = h.svc.CreateAddressBookTx(ctx, q, userOrigin, wsID, "", "Work")
		if err != nil {
			return err
		}
		c1, err = h.svc.CreateContactTx(ctx, q, userOrigin, wsID, book.ID, contacts.Edit{FirstName: strPtr("One")})
		if err != nil {
			return err
		}
		c2, err = h.svc.CreateContactTx(ctx, q, userOrigin, wsID, book.ID, contacts.Edit{FirstName: strPtr("Two")})
		if err != nil {
			return err
		}
		mirrored, err = h.svc.CreateContactTx(ctx, q, contacts.OriginProviderMirror(), wsID, book.ID, contacts.Edit{FirstName: strPtr("Mirror")})
		return err
	})
	if err != nil {
		t.Fatalf("seed: %v", err)
	}

	// ProviderMirror delete bypasses Trash.
	if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		return h.svc.DeleteContactTx(ctx, q, contacts.OriginProviderMirror(), mirrored)
	}); err != nil {
		t.Fatalf("mirror delete: %v", err)
	}
	// DAV delete moves to Trash; User delete moves to Trash.
	if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		return h.svc.DeleteContactTx(ctx, q, contacts.OriginDAV(), c1)
	}); err != nil {
		t.Fatalf("DAV delete: %v", err)
	}
	if err := h.svc.DeleteContact(ctx, h.principal, userOrigin, c2.ID, contacts.ContactETag(c2.ID, c2.Version)); err != nil {
		t.Fatalf("user delete: %v", err)
	}

	trash, err := h.svc.ListTrash(ctx, wsID, "", 50)
	if err != nil || len(trash.Items) != 2 {
		t.Fatalf("expected 2 trashed contacts (DAV + User), got %d err=%v", len(trash.Items), err)
	}

	if err := h.svc.PermanentDeleteTrashContact(ctx, h.principal, c1.ID); err != nil {
		t.Fatalf("PermanentDeleteTrashContact: %v", err)
	}
	emptied, err := h.svc.EmptyTrash(ctx, h.principal)
	if err != nil || emptied != 1 {
		t.Fatalf("expected EmptyTrash=1, got %d err=%v", emptied, err)
	}
	trash, err = h.svc.ListTrash(ctx, wsID, "", 50)
	if err != nil || len(trash.Items) != 0 {
		t.Fatalf("expected empty Trash, got %d err=%v", len(trash.Items), err)
	}
}

func TestContactsTrashRestoreBareUIDAndRawGroupMemberUID(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	ctx := t.Context()
	wsID := h.principal.WorkspaceID
	userOrigin := contacts.OriginUser(h.principal.UserID)

	const upperRaw = "A1B2C3D4-E5F6-4789-ABCD-0123456789AB"
	const upperNorm = "a1b2c3d4-e5f6-4789-abcd-0123456789ab"
	const upperCard = "BEGIN:VCARD\r\nVERSION:3.0\r\nUID:" + upperRaw + "\r\nFN:Alice Upper\r\nN:Upper;Alice;;;\r\nEND:VCARD\r\n"

	var book sqlcgen.AddressBook
	var alice, clashing sqlcgen.Contact
	var team sqlcgen.ContactGroup
	err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		book, err = h.svc.CreateAddressBookTx(ctx, q, userOrigin, wsID, "", "Apple Book")
		if err != nil {
			return err
		}
		alice, err = h.svc.InsertContactTx(ctx, q, userOrigin, wsID, book.ID, id.MustNew(id.PrefixContact), upperNorm, "", upperCard)
		if err != nil {
			return err
		}
		clashing, err = h.svc.CreateContactTx(ctx, q, userOrigin, wsID, book.ID, contacts.Edit{FirstName: strPtr("Bob")})
		if err != nil {
			return err
		}
		team, err = h.svc.CreateContactGroupTx(ctx, q, userOrigin, wsID, book.ID, contacts.GroupCreate{Name: "Team"})
		return err
	})
	if err != nil {
		t.Fatalf("seed: %v", err)
	}

	if _, err := h.svc.EditContactGroup(ctx, h.principal, userOrigin, team.ID, contacts.GroupETag(team.ID, team.Version), contacts.GroupEdit{
		AddContactIDs: []string{alice.ID},
	}); err != nil {
		t.Fatalf("add Alice to Team: %v", err)
	}

	// 1. Delete and restore Alice (uppercase raw UID) -> Team group keeps exact uppercase X-ADDRESSBOOKSERVER-MEMBER.
	if err := h.svc.DeleteContact(ctx, h.principal, userOrigin, alice.ID, contacts.ContactETag(alice.ID, alice.Version)); err != nil {
		t.Fatalf("delete Alice: %v", err)
	}
	if _, err := h.svc.RestoreTrashContact(ctx, h.principal, userOrigin, alice.ID); err != nil {
		t.Fatalf("restore Alice: %v", err)
	}
	restoredTeam, err := h.svc.GetContactGroup(ctx, wsID, team.ID)
	if err != nil {
		t.Fatalf("GetContactGroup: %v", err)
	}
	if !strings.Contains(restoredTeam.Card, "X-ADDRESSBOOKSERVER-MEMBER:urn:uuid:"+upperRaw+"\r\n") {
		t.Fatalf("restoring uppercase-UID contact lost exact raw casing in group:\n%s", restoredTeam.Card)
	}

	// 2. Delete Bob, take his UID with another contact, then restore Bob -> fresh UID must be bare UID:<uuid>.
	if err := h.svc.DeleteContact(ctx, h.principal, userOrigin, clashing.ID, contacts.ContactETag(clashing.ID, clashing.Version)); err != nil {
		t.Fatalf("delete Bob: %v", err)
	}
	if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		_, err := h.svc.InsertContactTx(ctx, q, userOrigin, wsID, book.ID, id.MustNew(id.PrefixContact), clashing.Uid, "", clashing.Card)
		return err
	}); err != nil {
		t.Fatalf("reclaim Bob UID: %v", err)
	}
	restoredBob, err := h.svc.RestoreTrashContact(ctx, h.principal, userOrigin, clashing.ID)
	if err != nil {
		t.Fatalf("restore Bob with UID clash: %v", err)
	}
	if restoredBob.Uid == clashing.Uid {
		t.Fatalf("expected fresh UID on clash, kept %q", restoredBob.Uid)
	}
	if !strings.Contains(restoredBob.Card, "\r\nUID:"+restoredBob.Uid+"\r\n") || strings.Contains(restoredBob.Card, "UID:urn:uuid:") {
		t.Fatalf("trash restore fresh UID should be bare UID:%s without urn:uuid:, got:\n%s", restoredBob.Uid, restoredBob.Card)
	}
}
