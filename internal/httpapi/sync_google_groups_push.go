package httpapi

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"slices"
	"strings"

	"github.com/tumbleweedlabs/outpost/internal/contacts"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/providersync"
)

// Contact Group changes reach Google's own contact groups. Google keeps a
// group's members on each member contact, so a membership change is a
// members:modify request, which takes no version, and changes those
// contacts. A group's card shows only the members Outpost follows, as the
// sync builds it, and a change leaves members Outpost does not follow alone.

// googlePeopleIndex maps the stored Google contacts of a collection by
// resource name and by normalized card UID.
type googlePeopleIndex struct {
	uid      map[string]string // resource name to card UID
	resource map[string]string // normalized UID to resource name
}

func storedGooglePeople(ctx context.Context, q *sqlcgen.Queries, collectionID string) (googlePeopleIndex, error) {
	index := googlePeopleIndex{uid: map[string]string{}, resource: map[string]string{}}
	rows, err := q.ListGoogleContacts(ctx, collectionID)
	if err != nil {
		return index, err
	}
	for _, row := range rows {
		var person providersync.GoogleContact
		if json.Unmarshal([]byte(row.Data), &person) != nil {
			continue
		}
		person.ResourceName = row.ResourceName
		index.add(person)
	}
	return index, nil
}

func (index googlePeopleIndex) add(person providersync.GoogleContact) {
	uid := person.UID()
	index.uid[person.ResourceName] = uid
	index.resource[contacts.NormalizeUID(uid)] = person.ResourceName
}

// members lists the card UIDs of the followed contacts among resources.
func (index googlePeopleIndex) members(resources []string) []string {
	uids := []string{}
	for _, name := range resources {
		if uid, ok := index.uid[name]; ok && !slices.Contains(uids, uid) {
			uids = append(uids, uid)
		}
	}
	return uids
}

// sendGoogleGroupPush sends one Contact Group change to Google Contacts. A
// change is made only against the group as Outpost last saw it, so a group
// changed on Google in between becomes a Sync Conflict. A new group carries
// its UID, so a create whose answer was lost is found again instead of sent
// twice.
func sendGoogleGroupPush(ctx context.Context, deps Dependencies, session *davSession, collection sqlcgen.DavCollection, push sqlcgen.DavPush) pushResult {
	q := deps.Store().Queries()
	var result pushResult
	result.err = session.doGoogle(ctx, func(client *providersync.GoogleClient) error {
		result = pushResult{}
		people := client.PeopleBase()
		index, err := storedGooglePeople(ctx, q, collection.ID)
		if err != nil {
			return err
		}
		card := func(group *providersync.GoogleContactGroup) *providersync.Object {
			if group == nil {
				return nil
			}
			object := providersync.GoogleGroupCard(people, *group, index.members(group.MemberResourceNames))
			return &object
		}
		resource, known := providersync.GoogleGroupResourceName(people, push.Href)
		var group *providersync.GoogleContactGroup
		if known {
			if group, err = client.ContactGroup(ctx, resource); err != nil {
				return err
			}
			switch {
			case group == nil && push.Op == pushDelete:
				return nil // Already gone.
			case group == nil && push.BaseEtag != "":
				return providersync.ErrPrecondition // Deleted on Google.
			case group == nil:
				// Google deleted it, and the User chose to keep the Contact
				// Group, so it is created again.
				known = false
			default:
				if remote := card(group); remote.ETag != push.BaseEtag {
					// Changed on Google since Outpost last saw it.
					if push.Op == pushPut && sameRemote(itemGroup, remote.Data, push.Ical) {
						result.etag, result.remote = remote.ETag, remote
						return nil
					}
					result.remote = remote
					return providersync.ErrPrecondition
				}
			}
		}
		if !known {
			found, err := landedGoogleGroup(ctx, q, client, collection, push)
			if errors.Is(err, errPushMoved) {
				result.href, result.etag = people+found.ResourceName, found.ETag
				return err
			}
			if err != nil {
				return err
			}
			if found == nil && push.Op == pushDelete {
				return nil // It never reached Google.
			}
			if found != nil {
				// The lost create landed: read its members too.
				if group, err = client.ContactGroup(ctx, found.ResourceName); err != nil {
					return err
				}
			}
			if group == nil {
				local, err := contacts.ParseGroupCard(push.Ical)
				if err != nil {
					return providersync.RejectedError{Message: "Outpost could not read this Contact Group to send it to Google."}
				}
				if !push.CreateSent {
					if err := deps.Store().WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
						return q.MarkDAVPushCreateSent(ctx, sqlcgen.MarkDAVPushCreateSentParams{CollectionID: collection.ID, Href: push.Href})
					}); err != nil {
						return err
					}
				}
				created, err := client.CreateContactGroup(ctx, local.Name, local.UID)
				if err != nil {
					return err
				}
				group = &created
			}
			// The group is on Google: a retry starts from it.
			result.href, result.etag, result.progress = people+group.ResourceName, card(group).ETag, true
		}

		if push.Op == pushDelete {
			var members []string
			for _, name := range group.MemberResourceNames {
				if _, followed := index.uid[name]; followed {
					members = append(members, name)
				}
			}
			if err := client.DeleteContactGroup(ctx, group.ResourceName); err != nil {
				var rejected providersync.RejectedError
				if errors.As(err, &rejected) {
					result.remote = card(group)
				}
				return err
			}
			return refreshGooglePeople(ctx, client, members, &result)
		}
		return updateGoogleGroup(ctx, q, client, collection, push, index, group, card, &result)
	})
	return result
}

// updateGoogleGroup brings a Google group, current as Outpost last saw it,
// to the local card: its name, then its members.
func updateGoogleGroup(ctx context.Context, q *sqlcgen.Queries, client *providersync.GoogleClient, collection sqlcgen.DavCollection,
	push sqlcgen.DavPush, index googlePeopleIndex, group *providersync.GoogleContactGroup,
	card func(*providersync.GoogleContactGroup) *providersync.Object, result *pushResult) error {
	local, err := contacts.ParseGroupCard(push.Ical)
	if err != nil {
		result.remote = card(group)
		return providersync.RejectedError{Message: "Outpost could not read this Contact Group to send it to Google."}
	}
	var add, remove []string
	wanted := map[string]bool{}
	for _, uid := range local.MemberUIDs {
		name, ok := index.resource[contacts.NormalizeUID(uid)]
		if !ok {
			if pending, err := memberPending(ctx, q, collection, uid); err != nil || pending {
				if err == nil {
					err = errors.New("A member of this Contact Group has not reached Google yet.")
				}
				return err
			}
			continue // Not a Contact Google has.
		}
		wanted[name] = true
		if !slices.Contains(group.MemberResourceNames, name) {
			add = append(add, name)
		}
	}
	for _, name := range group.MemberResourceNames {
		if _, followed := index.uid[name]; followed && !wanted[name] {
			remove = append(remove, name)
		}
	}
	if local.Name != "" && local.Name != group.DisplayName() {
		renamed, err := client.RenameContactGroup(ctx, *group, local.Name)
		var rejected providersync.RejectedError
		switch {
		case errors.Is(err, providersync.ErrPrecondition):
			// Renamed on Google meanwhile.
			fresh, readErr := client.ContactGroup(ctx, group.ResourceName)
			if readErr != nil {
				return readErr
			}
			result.remote = card(fresh)
			return err
		case errors.As(err, &rejected):
			result.remote = card(group)
			return err
		case err != nil:
			return err
		}
		renamed.MemberResourceNames, renamed.MemberCount = group.MemberResourceNames, group.MemberCount
		group = &renamed
		// The rename landed: a retry starts from it.
		result.etag, result.progress = card(group).ETag, true
	}
	kept, err := client.ModifyContactGroupMembers(ctx, group.ResourceName, add, remove)
	if err != nil {
		return err
	}
	if err := refreshGooglePeople(ctx, client, append(slices.Clone(add), remove...), result); err != nil {
		return err
	}
	// A member Google would not remove stays, and the card shows it.
	final := *group
	final.MemberResourceNames = slices.DeleteFunc(slices.Clone(group.MemberResourceNames), func(name string) bool {
		return slices.Contains(remove, name) && !slices.Contains(kept, name)
	})
	for _, person := range result.googleContacts.upsertsOrNil() {
		if slices.Contains(add, person.ResourceName) {
			final.MemberResourceNames = append(final.MemberResourceNames, person.ResourceName)
		}
	}
	object := card(&final)
	result.etag, result.remote, result.mirror, result.progress = object.ETag, object, true, false
	return nil
}

// memberPending reports whether a Contact in the Address Book with the UID
// still waits to reach Google, so the group change waits for it.
func memberPending(ctx context.Context, q *sqlcgen.Queries, collection sqlcgen.DavCollection, uid string) (bool, error) {
	contact, err := q.ContactByBookUID(ctx, sqlcgen.ContactByBookUIDParams{
		WorkspaceID: collection.WorkspaceID, AddressBookID: collection.AddressBookID.String, Uid: uid,
	})
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	_, err = q.GetCollectionPushForItem(ctx, sqlcgen.GetCollectionPushForItemParams{
		CollectionID: collection.ID, ItemKind: itemContact, ItemID: contact.ID,
	})
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	return err == nil, err
}

// refreshGooglePeople reads the contacts a membership change touched, whose
// versions and cards it changed, so recordPush stores them as Google has
// them. The sync after the change rebuilds their cards from that, even when
// Google's listing does not show the change yet.
func refreshGooglePeople(ctx context.Context, client *providersync.GoogleClient, resources []string, result *pushResult) error {
	if result.googleContacts == nil {
		result.googleContacts = &googleContactUpdate{}
	}
	if len(resources) == 0 {
		return nil
	}
	people, err := client.People(ctx, resources)
	if err != nil {
		return err
	}
	result.googleContacts.upserts = append(result.googleContacts.upserts, people...)
	return nil
}

func (update *googleContactUpdate) upsertsOrNil() []providersync.GoogleContact {
	if update == nil {
		return nil
	}
	return update.upserts
}

// landedGoogleGroup finds a Contact Group a lost create already put on
// Google, as landedGoogleCreate does for a Contact.
func landedGoogleGroup(ctx context.Context, q *sqlcgen.Queries, client *providersync.GoogleClient, collection sqlcgen.DavCollection,
	push sqlcgen.DavPush) (*providersync.GoogleContactGroup, error) {
	stored, err := q.GetDAVCardForItem(ctx, sqlcgen.GetDAVCardForItemParams{
		CollectionID: collection.ID, Kind: itemGroup, ItemID: sql.NullString{String: push.EventID, Valid: true},
	})
	if err == nil && stored.Href != push.Href {
		if resource, ok := providersync.GoogleGroupResourceName(client.PeopleBase(), stored.Href); ok {
			return &providersync.GoogleContactGroup{ResourceName: resource, ETag: stored.Etag}, errPushMoved
		}
	} else if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return nil, err
	}
	if !push.CreateSent {
		return nil, nil
	}
	// The create sent the card's UID as the Contact Group keeps it.
	return client.FindContactGroup(ctx, contacts.NormalizeUID(providersync.CardUID(push.Ical)))
}

// sameGoogleGroup reports whether Google's group card holds the Contact
// Group sent: the same name and members, in any order. Google keeps nothing
// else of a group, and lists members in its own order.
func sameGoogleGroup(remote, sent string) bool {
	a, errA := contacts.ParseGroupCard(remote)
	b, errB := contacts.ParseGroupCard(sent)
	if errA != nil || errB != nil {
		return false
	}
	members := func(group contacts.GroupCard) []string {
		uids := slices.Clone(group.MemberUIDs)
		slices.Sort(uids)
		return uids
	}
	return a.Name == b.Name && slices.Equal(members(a), members(b)) &&
		googleGroupResource(remote) == googleGroupResource(sent)
}

// googleGroupResource is the Google group a card names, so a group created
// again on Google replaces the card that named the deleted one.
func googleGroupResource(card string) string {
	for line := range strings.SplitSeq(card, "\n") {
		if rest, ok := strings.CutPrefix(strings.TrimRight(line, "\r"), "X-GOOGLE-RESOURCE:"); ok {
			return rest
		}
	}
	return ""
}
