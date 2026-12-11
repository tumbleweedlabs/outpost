package syncconn

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"slices"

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
	uid       map[string]string // resource name to card UID
	legacyUID map[string]string // resource name to pre-bare-UID legacy card UID
	resource  map[string]string // normalized UID to resource name
}

func storedGooglePeople(ctx context.Context, q *sqlcgen.Queries, collectionID string) (googlePeopleIndex, error) {
	index := googlePeopleIndex{uid: map[string]string{}, legacyUID: map[string]string{}, resource: map[string]string{}}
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
	index.legacyUID[person.ResourceName] = providersync.LegacyGoogleContactUID(person)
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

// legacyMembers lists the pre-bare-UID legacy card UIDs of the followed
// contacts among resources, for matching pre-upgrade stored group ETags.
func (index googlePeopleIndex) legacyMembers(resources []string) []string {
	uids := []string{}
	for _, name := range resources {
		if uid, ok := index.legacyUID[name]; ok && !slices.Contains(uids, uid) {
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
func (s *Service) sendGoogleGroupPush(ctx context.Context, session *Session, collection sqlcgen.DavCollection, push sqlcgen.DavPush) PushResult {
	q := s.store.Queries()
	var result PushResult
	var contactUpdate *googleContactUpdate
	result.Err = session.DoGoogle(ctx, func(client *providersync.GoogleClient) error {
		result = PushResult{}
		contactUpdate = nil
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
			case group == nil && push.Op == PushDelete:
				return nil // Already gone.
			case group == nil && push.BaseEtag != "":
				return providersync.ErrPrecondition // Deleted on Google.
			case group == nil:
				// Google deleted it, and the User chose to keep the Contact
				// Group, so it is created again.
				known = false
			default:
				if remote := card(group); remote.ETag != push.BaseEtag &&
					providersync.LegacyGoogleGroupETag(*group, index.legacyMembers(group.MemberResourceNames)) != push.BaseEtag {
					// Changed on Google since Outpost last saw it.
					if push.Op == PushPut && SameRemote(ItemGroup, remote.Data, push.Ical) {
						result.ETag, result.Remote = remote.ETag, remote
						return nil
					}
					result.Remote = remote
					return providersync.ErrPrecondition
				}
			}
		}
		if !known {
			found, err := landedGoogleCreate(ctx, q, collection, push, ItemGroup,
				func(href string) (string, bool) { return providersync.GoogleGroupResourceName(people, href) },
				func(resource, etag string) *providersync.GoogleContactGroup {
					return &providersync.GoogleContactGroup{ResourceName: resource, ETag: etag}
				},
				func() (*providersync.GoogleContactGroup, error) {
					return client.FindContactGroup(ctx, providersync.CardUID(push.Ical))
				})
			if errors.Is(err, ErrPushMoved) {
				result.Href, result.ETag = people+found.ResourceName, found.ETag
				return err
			}
			if err != nil {
				return err
			}
			if found == nil && push.Op == PushDelete {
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
				if err := s.markGoogleCreateSent(ctx, collection, push); err != nil {
					return err
				}
				uid := providersync.CardUID(push.Ical)
				if uid == "" {
					uid = local.UID
				}
				created, err := client.CreateContactGroup(ctx, local.Name, uid)
				if err != nil {
					return err
				}
				group = &created
			}
			// The group is on Google: a retry starts from it.
			result.Href, result.ETag, result.Progress = people+group.ResourceName, card(group).ETag, true
		}

		if push.Op == PushDelete {
			var members []string
			for _, name := range group.MemberResourceNames {
				if _, followed := index.uid[name]; followed {
					members = append(members, name)
				}
			}
			if err := client.DeleteContactGroup(ctx, group.ResourceName); err != nil {
				var rejected providersync.RejectedError
				if errors.As(err, &rejected) {
					result.Remote = card(group)
				}
				return err
			}
			return refreshGooglePeople(ctx, client, members, &contactUpdate)
		}
		return updateGoogleGroup(ctx, q, client, collection, push, index, group, card, &result, &contactUpdate)
	})
	if contactUpdate != nil {
		u := *contactUpdate
		result.AfterApplyTx = func(ctx context.Context, q *sqlcgen.Queries) error {
			return applyGoogleContacts(ctx, q, collection.ID, u)
		}
	}
	return result
}

// updateGoogleGroup brings a Google group, current as Outpost last saw it,
// to the local card: its name, then its members.
func updateGoogleGroup(ctx context.Context, q *sqlcgen.Queries, client *providersync.GoogleClient, collection sqlcgen.DavCollection,
	push sqlcgen.DavPush, index googlePeopleIndex, group *providersync.GoogleContactGroup,
	card func(*providersync.GoogleContactGroup) *providersync.Object, result *PushResult, contactUpdate **googleContactUpdate) error {
	local, err := contacts.ParseGroupCard(push.Ical)
	if err != nil {
		result.Remote = card(group)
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
			result.Remote = card(fresh)
			return err
		case errors.As(err, &rejected):
			result.Remote = card(group)
			return err
		case err != nil:
			return err
		}
		renamed.MemberResourceNames, renamed.MemberCount = group.MemberResourceNames, group.MemberCount
		group = &renamed
		// The rename landed: a retry starts from it.
		result.ETag, result.Progress = card(group).ETag, true
	}
	kept, err := client.ModifyContactGroupMembers(ctx, group.ResourceName, add, remove)
	if err != nil {
		return err
	}
	if err := refreshGooglePeople(ctx, client, append(slices.Clone(add), remove...), contactUpdate); err != nil {
		return err
	}
	// A member Google would not remove stays, and the card shows it.
	final := *group
	final.MemberResourceNames = slices.DeleteFunc(slices.Clone(group.MemberResourceNames), func(name string) bool {
		return slices.Contains(remove, name) && !slices.Contains(kept, name)
	})
	for _, person := range (*contactUpdate).upsertsOrNil() {
		if slices.Contains(add, person.ResourceName) {
			final.MemberResourceNames = append(final.MemberResourceNames, person.ResourceName)
		}
	}
	object := card(&final)
	result.ETag, result.Remote, result.MirrorCard, result.Progress = object.ETag, object, true, false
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
		CollectionID: collection.ID, ItemKind: ItemContact, ItemID: contact.ID,
	})
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	return err == nil, err
}

// refreshGooglePeople reads the contacts a membership change touched, whose
// versions and cards it changed, so recordPushTx stores them as Google has
// them. The sync after the change rebuilds their cards from that, even when
// Google's listing does not show the change yet.
func refreshGooglePeople(ctx context.Context, client *providersync.GoogleClient, resources []string, contactUpdate **googleContactUpdate) error {
	if *contactUpdate == nil {
		*contactUpdate = &googleContactUpdate{}
	}
	if len(resources) == 0 {
		return nil
	}
	people, err := client.People(ctx, resources)
	if err != nil {
		return err
	}
	(*contactUpdate).upserts = append((*contactUpdate).upserts, people...)
	return nil
}

func (update *googleContactUpdate) upsertsOrNil() []providersync.GoogleContact {
	if update == nil {
		return nil
	}
	return update.upserts
}
