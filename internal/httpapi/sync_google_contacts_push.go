package httpapi

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"

	"github.com/tumbleweedlabs/outpost/internal/contacts"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/providersync"
)

// errPushMoved means a queued change now belongs at another member URL: the
// Contact it creates already reached Google, and a sync attached it there.
// Recording moves the change, which then goes out as an edit.
var errPushMoved = errors.New("The Contact already reached Google.")

// storedGooglePerson reads the stored Google copy of one contact, or nil.
func storedGooglePerson(ctx context.Context, q *sqlcgen.Queries, collectionID, resourceName string) (*providersync.GoogleContact, error) {
	row, err := q.GetGoogleContact(ctx, sqlcgen.GetGoogleContactParams{CollectionID: collectionID, ResourceName: resourceName})
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	var person providersync.GoogleContact
	if err := json.Unmarshal([]byte(row.Data), &person); err != nil {
		return nil, errors.New("Could not read the saved Google contact.")
	}
	person.ResourceName = row.ResourceName
	return &person, nil
}

// sendGoogleContactPush sends one Contact change to Google Contacts. An edit
// replaces only the person fields the change touched, conditional on the
// Google version Outpost last stored, so Google keeps what Outpost does not
// map and a change made on Google in between is never overwritten. A new
// Contact carries its UID, so a create whose answer was lost is found again
// instead of sent twice. When Google refuses, it reads Google's copy so
// recordPush settles the change the same way it settles a CardDAV one.
func sendGoogleContactPush(ctx context.Context, deps Dependencies, session *davSession, collection sqlcgen.DavCollection, push sqlcgen.DavPush) pushResult {
	q := deps.Store().Queries()
	var result pushResult
	result.err = session.doGoogle(ctx, func(client *providersync.GoogleClient) error {
		result = pushResult{}
		people := client.PeopleBase()
		card := func(person *providersync.GoogleContact) *providersync.Object {
			if person == nil {
				return nil
			}
			object := providersync.GoogleContactCard(people, *person)
			return &object
		}
		resource, known := providersync.GoogleResourceName(people, push.Href)
		// done records Google's copy after a change that left it as person.
		// Google names a new contact, and may rename one an update links to
		// a profile; the change then moves to the new name.
		done := func(person providersync.GoogleContact) error {
			object := card(&person)
			result.etag, result.remote, result.mirror = object.ETag, object, true
			result.googleContacts = &googleContactUpdate{upserts: []providersync.GoogleContact{person}}
			if known && person.ResourceName != resource {
				result.googleContacts.deletes = []string{resource}
			}
			if object.Href != push.Href {
				result.href = object.Href
			}
			return nil
		}
		var base *providersync.GoogleContact
		current := false
		if known {
			stored, err := storedGooglePerson(ctx, q, collection.ID, resource)
			if err != nil {
				return err
			}
			if stored == nil && push.Op == pushPut {
				// No stored copy: Google deleted it, and the User chose to
				// keep the Contact, so it is created again.
				if stored, err = client.Person(ctx, resource); err != nil {
					return err
				}
				known = stored != nil
			}
			base = stored
			current = stored != nil && card(stored).ETag == push.BaseEtag
		}
		if !known {
			found, err := landedGoogleCreate(ctx, q, collection, push, itemContact,
				func(href string) (string, bool) { return providersync.GoogleResourceName(people, href) },
				func(resource, etag string) *providersync.GoogleContact {
					return &providersync.GoogleContact{ResourceName: resource, ETag: etag}
				},
				func() (*providersync.GoogleContact, error) {
					return client.FindContact(ctx, providersync.CardUID(push.Ical))
				})
			if errors.Is(err, errPushMoved) {
				// Sent next as an edit of the copy the sync attached.
				result.href, result.etag = people+found.ResourceName, found.ETag
				return err
			}
			if err != nil {
				return err
			}
			if found == nil {
				if push.Op == pushDelete {
					return nil // It never reached Google.
				}
				return createGoogleContact(ctx, deps, client, collection, push, done)
			}
			resource, base, current = found.ResourceName, found, true
			result.href = people + resource
		}

		if push.Op == pushDelete {
			return deleteGoogleContact(ctx, client, resource, base, current, push.BaseEtag, card, &result)
		}
		if !current {
			// The stored copy moved on since the local change was made.
			return refusedGoogleContact(ctx, client, resource, push.Ical, providersync.ErrPrecondition, card, done, &result)
		}
		update, err := providersync.PlanGoogleContactUpdate(*base, push.Ical)
		if err != nil {
			result.remote = card(base)
			return providersync.RejectedError{Message: err.Error()}
		}
		if update.Empty() {
			return done(*base) // Google already has the change.
		}
		person, err := client.UpdateContact(ctx, resource, update)
		if err == nil {
			return done(keepGoogleUID(ctx, client, *base, person))
		}
		var rejected providersync.RejectedError
		switch {
		case errors.As(err, &rejected):
			result.remote = card(base) // The stored copy is Google's.
			return err
		case !errors.Is(err, providersync.ErrPrecondition):
			return err // Retried after a backoff.
		}
		fresh, readErr := client.Person(ctx, resource)
		if readErr != nil {
			return readErr
		}
		if fresh != nil && card(fresh).ETag == card(base).ETag {
			// Google moved its version without changing anything Outpost
			// shows, such as a field Outpost does not map: send again against
			// the new version once.
			if update, err = providersync.PlanGoogleContactUpdate(*fresh, push.Ical); err == nil {
				if person, err = client.UpdateContact(ctx, resource, update); err == nil {
					return done(keepGoogleUID(ctx, client, *fresh, person))
				}
			}
			if !errors.Is(err, providersync.ErrPrecondition) && !errors.As(err, &rejected) {
				return err
			}
		}
		return settleRefusedGoogleContact(fresh, resource, push.Ical, err, card, done, &result)
	})
	return result
}

// keepGoogleUID keeps the card UID of a contact Google renamed on update.
// A contact Outpost did not create takes its UID from its name, so without
// this the renamed contact would read back as a different Contact. When the
// follow-up write fails, the next sync shows the contact as Google has it.
func keepGoogleUID(ctx context.Context, client *providersync.GoogleClient, base, person providersync.GoogleContact) providersync.GoogleContact {
	uid := base.UID()
	if person.ResourceName == base.ResourceName || person.UID() == uid {
		return person
	}
	update, err := providersync.PlanGoogleUIDKeep(person, uid)
	if err != nil {
		return person
	}
	if kept, err := client.UpdateContact(ctx, person.ResourceName, update); err == nil {
		return kept
	}
	return person
}

// refusedGoogleContact reads Google's current copy after a refused change.
func refusedGoogleContact(ctx context.Context, client *providersync.GoogleClient, resource, local string, refused error,
	card func(*providersync.GoogleContact) *providersync.Object, done func(providersync.GoogleContact) error, result *pushResult) error {
	fresh, err := client.Person(ctx, resource)
	if err != nil {
		return err
	}
	return settleRefusedGoogleContact(fresh, resource, local, refused, card, done, result)
}

// settleRefusedGoogleContact reports Google's copy, fresh, as the provider
// copy of a refused change, unless it already holds the change.
func settleRefusedGoogleContact(fresh *providersync.GoogleContact, resource, local string, refused error,
	card func(*providersync.GoogleContact) *providersync.Object, done func(providersync.GoogleContact) error, result *pushResult) error {
	if fresh == nil {
		result.googleContacts = &googleContactUpdate{deletes: []string{resource}}
		return providersync.ErrPrecondition // Deleted on Google.
	}
	if update, err := providersync.PlanGoogleContactUpdate(*fresh, local); err == nil && update.Empty() {
		return done(*fresh) // Google already has the change.
	}
	result.remote = card(fresh)
	result.googleContacts = &googleContactUpdate{upserts: []providersync.GoogleContact{*fresh}}
	return refused
}

// createGoogleContact creates a new Contact on Google. The change is marked
// first, so that if the answer is lost the next attempt looks for the
// contact instead of creating a second one.
func createGoogleContact(ctx context.Context, deps Dependencies, client *providersync.GoogleClient, collection sqlcgen.DavCollection, push sqlcgen.DavPush,
	done func(providersync.GoogleContact) error) error {
	if _, err := contacts.InspectDAV(push.Ical); err != nil {
		return providersync.RejectedError{Message: "Outpost could not read this Contact to send it to Google."}
	}
	body, err := providersync.PlanGoogleContactCreate(push.Ical)
	if err != nil {
		return providersync.RejectedError{Message: err.Error()}
	}
	if err := markGoogleCreateSent(ctx, deps, collection, push); err != nil {
		return err
	}
	person, err := client.CreateContact(ctx, body)
	if err != nil {
		return err
	}
	return done(person)
}

// markGoogleCreateSent records, before a create goes to Google, that it was
// sent, so that if the answer is lost the next attempt looks for what it
// created instead of creating it twice.
func markGoogleCreateSent(ctx context.Context, deps Dependencies, collection sqlcgen.DavCollection, push sqlcgen.DavPush) error {
	if push.CreateSent {
		return nil
	}
	return deps.Store().WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		return q.MarkDAVPushCreateSent(ctx, sqlcgen.MarkDAVPushCreateSentParams{CollectionID: collection.ID, Href: push.Href})
	})
}

// landedGoogleCreate finds a Contact or Contact Group of kind that a lost
// create already put on Google. A sync may have attached it by UID at another
// Google resource, which moves the change there: it returns attached(resource,
// etag) with errPushMoved, where etag is the attached card's version, not
// Google's. Otherwise, once a create was sent, find searches Google for the
// one carrying the card's UID.
func landedGoogleCreate[T any](ctx context.Context, q *sqlcgen.Queries, collection sqlcgen.DavCollection, push sqlcgen.DavPush, kind string,
	resourceName func(href string) (string, bool), attached func(resource, etag string) *T, find func() (*T, error)) (*T, error) {
	stored, err := q.GetDAVCardForItem(ctx, sqlcgen.GetDAVCardForItemParams{
		CollectionID: collection.ID, Kind: kind, ItemID: sql.NullString{String: push.EventID, Valid: true},
	})
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return nil, err
	}
	if err == nil && stored.Href != push.Href {
		if resource, ok := resourceName(stored.Href); ok {
			return attached(resource, stored.Etag), errPushMoved
		}
	}
	if !push.CreateSent {
		return nil, nil
	}
	return find()
}

// deleteGoogleContact deletes a contact Google still has as Outpost last
// saw it. Google takes no version for a delete, so a contact changed on
// Google since then is kept and the deletion becomes a Sync Conflict. With no
// stored copy to compare, such as before a full sync stores it again, Google's
// copy is compared with the card the User deleted.
func deleteGoogleContact(ctx context.Context, client *providersync.GoogleClient, resource string, base *providersync.GoogleContact, current bool,
	cardEtag string, card func(*providersync.GoogleContact) *providersync.Object, result *pushResult) error {
	fresh, err := client.Person(ctx, resource)
	if err != nil {
		return err
	}
	gone := &googleContactUpdate{deletes: []string{resource}}
	if fresh == nil {
		result.googleContacts = gone
		return nil // Already gone.
	}
	// Google's version, not the card: a change to a field Outpost does not
	// show leaves the card as it was.
	unchanged := current && base != nil && fresh.ETag == base.ETag
	if base == nil && cardEtag != "" && card(fresh).ETag == cardEtag {
		unchanged = true
	}
	if !unchanged {
		result.remote = card(fresh)
		result.googleContacts = &googleContactUpdate{upserts: []providersync.GoogleContact{*fresh}}
		return providersync.ErrPrecondition
	}
	if err := client.DeleteContact(ctx, resource); err != nil {
		var rejected providersync.RejectedError
		if errors.As(err, &rejected) {
			result.remote = card(fresh)
		}
		return err
	}
	result.googleContacts = gone
	return nil
}

// mirrorGoogleCard shows Google's copy of a Contact or Contact Group once a
// change to it is recorded, when Google did not keep all of the card, such as
// properties it has no field for. A local change queued meanwhile goes out next and is
// left alone.
func mirrorGoogleCard(ctx context.Context, deps Dependencies, q *sqlcgen.Queries, collection sqlcgen.DavCollection, sent sqlcgen.DavPush,
	remote providersync.Object) error {
	if sent.Op != pushPut || sameRemote(sent.ItemKind, remote.Data, sent.Ical) {
		return nil
	}
	if _, err := q.GetDAVPush(ctx, sqlcgen.GetDAVPushParams{CollectionID: collection.ID, Href: sent.Href}); err == nil {
		return nil
	} else if !errors.Is(err, sql.ErrNoRows) {
		return err
	}
	stored, err := q.GetDAVCard(ctx, sqlcgen.GetDAVCardParams{CollectionID: collection.ID, Href: sent.Href})
	if errors.Is(err, sql.ErrNoRows) || (err == nil && davCardLocalID(stored) == "") {
		return nil // The Contact left the Address Book meanwhile.
	}
	if err != nil {
		return err
	}
	_, err = applyRemoteCard(ctx, deps, q, collection, collection.AddressBookID.String,
		map[string]sqlcgen.DavCard{sent.Href: stored}, remote, map[string]bool{})
	return err
}
