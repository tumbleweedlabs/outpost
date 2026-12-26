package seed

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"math/rand/v2"
	"strconv"
	"strings"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/calendar"
	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/contacts"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/mail/fakemail"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

const dbSeedBatchSize = 100

var (
	seedEventTitles = []string{
		"Engineering Standup", "Architecture Review", "Product Sync",
		"Release Readiness Check", "Customer Discovery Call", "Sprint Planning",
		"Design Critique", "Security Tabletop", "Quarterly Planning",
		"Database Maintenance Window", "Team Lunch", "1:1 Check-in",
	}
	seedEventLocations = []string{
		"Conference Room A", "Conference Room B", "Huddle North",
		"Main Office", "Video Call", "Downtown Cafe",
	}
	seedEventTimezones = []string{
		"UTC", "America/Los_Angeles", "America/New_York", "Europe/London",
	}
	seedFirstNames = []string{
		"Maya", "Liam", "Elena", "Marcus", "Sofia", "Noah", "Hana", "David",
		"Clara", "Omar", "Priya", "Lucas", "Amara", "Julian", "Nadia", "Owen",
		"Tessa", "Mateo", "Aisha", "Caleb", "Freya", "Victor", "Linnea", "Samir",
	}
	seedLastNames = []string{
		"Patel", "O'Connor", "Rostova", "Chen", "Alvarez", "Brooks", "Takahashi", "Kim",
		"Lindqvist", "Hassan", "Nair", "Weber", "Okafor", "Scott", "Benali", "Murphy",
		"Vargas", "Sato", "Kowalski", "Nguyen", "Bauer", "Haddad", "Novak", "Silva",
	}
	seedCompanies = []string{
		"Northstar Labs", "Harbor Works", "Cedar Systems", "Riverbend Co",
		"Kestrel Digital", "Pinecrest Studio", "Solstice Cloud", "Meridian Ops",
		"Fjord Analytics", "Atlas Infrastructure", "Verve Design", "Alpen Security",
	}
	seedJobTitles = []string{
		"Staff Engineer", "Product Manager", "Design Lead", "Operations Director",
		"Security Architect", "Systems Engineer", "QA Lead", "Account Executive",
	}
	seedCities = []struct {
		city, region, postal, country string
	}{
		{"Seattle", "WA", "98101", "United States"},
		{"Portland", "OR", "97204", "United States"},
		{"Austin", "TX", "78701", "United States"},
		{"Boston", "MA", "02108", "United States"},
		{"Denver", "CO", "80202", "United States"},
		{"Chicago", "IL", "60601", "United States"},
	}
	seedGroupNames = []string{
		"Engineering", "Design", "Family", "Vendors",
		"Leadership", "Friends", "Operations", "Advisory",
	}
)

func seedCalendar(ctx context.Context, store *db.Store, workspaceID string, count int, seed int64, now time.Time) error {
	if count <= 0 {
		return nil
	}
	rng := rand.New(rand.NewPCG(uint64(seed)^0x33333333, uint64(seed)^0x77777777))

	calDefs := []struct {
		name  string
		slug  string
		color string
	}{
		{"Personal", "personal", "#2563eb"},
		{"Work", "work", "#16a34a"},
		{"Milestones", "milestones", "#d97706"},
	}

	calendarIDs := make([]string, 0, len(calDefs))
	if err := store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		existing, err := q.ListCalendars(ctx, sqlcgen.ListCalendarsParams{
			WorkspaceID: workspaceID,
			AfterID:     "",
			PageSize:    50,
		})
		if err != nil {
			return err
		}
		bySlug := make(map[string]string, len(existing))
		for _, c := range existing {
			bySlug[c.Slug] = c.ID
		}
		for _, def := range calDefs {
			if existingID, ok := bySlug[def.slug]; ok {
				calendarIDs = append(calendarIDs, existingID)
				continue
			}
			calID, err := id.New(id.PrefixCalendar)
			if err != nil {
				return err
			}
			row, err := createUniqueCalendar(ctx, q, workspaceID, calID, def.name, def.slug, def.color)
			if err != nil {
				return err
			}
			updated, err := q.UpdateCalendar(ctx, sqlcgen.UpdateCalendarParams{
				Name:        row.Name,
				Color:       def.color,
				Hidden:      false,
				DavExposed:  true,
				WorkspaceID: workspaceID,
				ID:          row.ID,
			})
			if err != nil {
				return err
			}
			if _, err := wsync.AppendChangeTx(ctx, q, clock.RealClock{}, wsync.AppendInput{
				WorkspaceID:  workspaceID,
				Pillar:       "calendar",
				ResourceType: "calendar",
				ResourceID:   updated.ID,
				ETag:         fmt.Sprintf(`"%s:%d"`, updated.ID, updated.Version),
				Op:           wsync.OpUpsert,
			}); err != nil {
				return err
			}
			calendarIDs = append(calendarIDs, updated.ID)
		}
		return nil
	}); err != nil {
		return err
	}

	type preparedEvent struct {
		id         string
		calendarID string
		payload    calendar.Payload
	}

	batch := make([]preparedEvent, 0, dbSeedBatchSize)
	flush := func() error {
		if len(batch) == 0 {
			return nil
		}
		err := store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			for _, ev := range batch {
				row, err := q.CreateCalendarEvent(ctx, sqlcgen.CreateCalendarEventParams{
					ID:                  ev.id,
					WorkspaceID:         workspaceID,
					CalendarID:          ev.calendarID,
					Uid:                 ev.payload.UID,
					Ical:                ev.payload.Raw,
					Summary:             ev.payload.Summary,
					StartsAt:            ev.payload.Start,
					UnresolvedStartZone: ev.payload.StartZone,
					EndsAt:              ev.payload.End,
					UnresolvedEndZone:   ev.payload.EndZone,
					EditableStart:       ev.payload.EditableStart,
					Recurring:           ev.payload.Recurring,
					DavName:             sql.NullString{String: ev.id + ".ics", Valid: true},
				})
				if err != nil {
					return err
				}
				if _, err := wsync.AppendChangeTx(ctx, q, clock.RealClock{}, wsync.AppendInput{
					WorkspaceID:  workspaceID,
					Pillar:       "calendar",
					ResourceType: "event",
					ResourceID:   row.ID,
					ParentID:     row.CalendarID,
					ETag:         fmt.Sprintf(`"%s:%d"`, row.ID, row.Version),
					Op:           wsync.OpUpsert,
				}); err != nil {
					return err
				}
			}
			return nil
		})
		batch = batch[:0]
		return err
	}

	for i := 1; i <= count; i++ {
		if err := ctx.Err(); err != nil {
			return err
		}
		eventID, err := id.New(id.PrefixEvent)
		if err != nil {
			return err
		}
		calID := calendarIDs[(i-1)%len(calendarIDs)]
		title := fmt.Sprintf("%s — %s #%d", seedEventTitles[(i-1)%len(seedEventTitles)], seedProjects[(i-1)%len(seedProjects)], i)
		location := seedEventLocations[(i-1)%len(seedEventLocations)]
		desc := fmt.Sprintf("Reference event ref-event-%04d for project %s covering scheduling and follow-up notes.", i, seedProjects[(i-1)%len(seedProjects)])
		dayOffset := rng.IntN(360) - 180
		baseDay := now.UTC().AddDate(0, 0, dayOffset)

		var fields calendar.Fields
		fields.Summary = &title
		fields.Location = &location
		fields.Description = &desc

		kind := i % 20
		switch {
		case kind < 3: // 15% all-day events
			startStr := baseDay.Format(time.DateOnly)
			endStr := baseDay.AddDate(0, 0, 1+rng.IntN(3)).Format(time.DateOnly)
			fields.Start = &startStr
			fields.End = &endStr
		case kind < 6: // 15% recurring events (5% with 15m VALARM reminders)
			hour := 9 + rng.IntN(8)
			tz := seedEventTimezones[(i-1)%len(seedEventTimezones)]
			// Anchor event #3 at now's UTC date 09:00Z with a 15-minute VALARM
			// so reminder queries around anchor 08:45Z always find a due reminder.
			if i == 3 {
				baseDay = now.UTC()
				hour = 9
				tz = "UTC"
			}
			startWall := time.Date(baseDay.Year(), baseDay.Month(), baseDay.Day(), hour, 0, 0, 0, time.UTC)
			endWall := startWall.Add(time.Duration(30+30*rng.IntN(2)) * time.Minute)
			startStr := startWall.Format("2006-01-02T15:04:05")
			endStr := endWall.Format("2006-01-02T15:04:05")
			fields.Start = &startStr
			fields.End = &endStr
			fields.Timezone = &tz
			if kind == 3 {
				fields.Recurrence = &calendar.RecurrenceRule{
					Frequency: "weekly",
					Interval:  1,
					Count:     12,
				}
				fields.AlarmOffsets = []calendar.AlarmOffset{{MinutesBefore: 15}}
			} else if kind == 4 {
				fields.Recurrence = &calendar.RecurrenceRule{
					Frequency: "monthly",
					Interval:  1,
					MonthlyBy: "date",
					Count:     6,
				}
			} else {
				fields.Recurrence = &calendar.RecurrenceRule{
					Frequency: "weekly",
					Interval:  2,
					Count:     8,
				}
			}
		default: // 70% timed single events (10% of total events with 15m VALARM reminders)
			hour := 8 + rng.IntN(10)
			minute := 15 * rng.IntN(4)
			startWall := time.Date(baseDay.Year(), baseDay.Month(), baseDay.Day(), hour, minute, 0, 0, time.UTC)
			endWall := startWall.Add(time.Duration(30+15*rng.IntN(5)) * time.Minute)
			startStr := startWall.Format("2006-01-02T15:04:05")
			endStr := endWall.Format("2006-01-02T15:04:05")
			tz := seedEventTimezones[(i-1)%len(seedEventTimezones)]
			fields.Start = &startStr
			fields.End = &endStr
			fields.Timezone = &tz
			if kind == 6 || kind == 7 {
				fields.AlarmOffsets = []calendar.AlarmOffset{{MinutesBefore: 15}}
			}
			if rng.IntN(3) == 0 {
				fields.Attendees = []string{
					fmt.Sprintf("%s@example.test", seedOwners[(i-1)%len(seedOwners)]),
				}
			}
		}

		uid := fmt.Sprintf("seed-evt-%d-%05d@outpost.example.test", seed, i)
		payload, err := calendar.Create("", uid, fields, now)
		if err != nil {
			return fmt.Errorf("create event #%d: %w", i, err)
		}
		batch = append(batch, preparedEvent{id: eventID, calendarID: calID, payload: payload})
		if len(batch) >= dbSeedBatchSize {
			if err := flush(); err != nil {
				return err
			}
		}
	}
	return flush()
}

func createUniqueCalendar(ctx context.Context, q *sqlcgen.Queries, workspaceID, entityID, name, baseSlug, color string) (sqlcgen.Calendar, error) {
	slug := baseSlug
	for suffix := 2; ; suffix++ {
		row, err := q.CreateCalendar(ctx, sqlcgen.CreateCalendarParams{
			ID:          entityID,
			WorkspaceID: workspaceID,
			Slug:        slug,
			Name:        name,
			Color:       color,
		})
		if !errors.Is(err, sql.ErrNoRows) {
			return row, err
		}
		slug = baseSlug + "-" + strconv.Itoa(suffix)
	}
}

func seedContacts(ctx context.Context, store *db.Store, workspaceID string, count int, seed int64, now time.Time) ([]string, error) {
	if count <= 0 {
		return nil, nil
	}
	rng := rand.New(rand.NewPCG(uint64(seed)^0x55555555, uint64(seed)^0xaaaaaaaa))

	bookDefs := []struct {
		name string
		slug string
	}{
		{"Personal", "personal"},
		{"Work", "work"},
	}

	bookIDs := make([]string, 0, len(bookDefs)+1)
	if err := store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		existing, err := q.ListAddressBooks(ctx, sqlcgen.ListAddressBooksParams{
			WorkspaceID: workspaceID,
			ID:          "",
			Limit:       50,
		})
		if err != nil {
			return err
		}
		bySlug := make(map[string]string, len(existing))
		for _, b := range existing {
			bySlug[b.Slug] = b.ID
		}
		// Include the default Workspace Address Book so it is populated alongside Personal and Work.
		if defaultBookID, ok := bySlug["contacts"]; ok {
			bookIDs = append(bookIDs, defaultBookID)
		}
		for _, def := range bookDefs {
			if existingID, ok := bySlug[def.slug]; ok {
				bookIDs = append(bookIDs, existingID)
				continue
			}
			bookID, err := id.New(id.PrefixAddressBook)
			if err != nil {
				return err
			}
			row, err := createUniqueAddressBook(ctx, q, workspaceID, bookID, def.name, def.slug)
			if err != nil {
				return err
			}
			if _, err := wsync.AppendChangeTx(ctx, q, clock.RealClock{}, wsync.AppendInput{
				WorkspaceID:  workspaceID,
				Pillar:       "contacts",
				ResourceType: "address_book",
				ResourceID:   row.ID,
				Op:           wsync.OpUpsert,
			}); err != nil {
				return err
			}
			bookIDs = append(bookIDs, row.ID)
		}
		return nil
	}); err != nil {
		return nil, err
	}

	type preparedContact struct {
		id     string
		bookID string
		uid    string
		fields contacts.Fields
		card   string
	}

	// Track member UIDs per (bookID, groupIdx) so we can populate Contact Groups.
	type groupKey struct {
		bookID   string
		groupIdx int
	}
	groupMembers := make(map[groupKey][]string)

	batch := make([]preparedContact, 0, dbSeedBatchSize)
	flush := func() error {
		if len(batch) == 0 {
			return nil
		}
		err := store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			ids := make([]string, 0, len(batch))
			for _, ct := range batch {
				row, err := q.CreateContact(ctx, sqlcgen.CreateContactParams{
					ID:            ct.id,
					WorkspaceID:   workspaceID,
					AddressBookID: ct.bookID,
					FirstName:     ct.fields.FirstName,
					LastName:      ct.fields.LastName,
					Organization:  ct.fields.Organization,
					Card:          ct.card,
					Uid:           ct.uid,
					DavName:       sql.NullString{String: ct.id + ".vcf", Valid: true},
				})
				if err != nil {
					return err
				}
				if _, err := wsync.AppendChangeTx(ctx, q, clock.RealClock{}, wsync.AppendInput{
					WorkspaceID:  workspaceID,
					Pillar:       "contacts",
					ResourceType: "contact",
					ResourceID:   row.ID,
					ParentID:     row.AddressBookID,
					ETag:         fmt.Sprintf(`"%s:%d"`, row.ID, row.Version),
					Op:           wsync.OpUpsert,
				}); err != nil {
					return err
				}
				if err := contacts.SyncBirthdayDAVTx(ctx, q, row, false, clock.RealClock{}.Now()); err != nil {
					return err
				}
				if err := contacts.SyncContactAddressesTx(ctx, q, row, false); err != nil {
					return err
				}
				ids = append(ids, ct.id)
			}
			return db.IndexContacts(ctx, q, workspaceID, ids...)
		})
		batch = batch[:0]
		return err
	}

	mailSenders := fakemail.BulkSeedSenders()
	createdContactIDs := make([]string, 0, count)
	for i := 1; i <= count; i++ {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		contactID, err := id.New(id.PrefixContact)
		if err != nil {
			return nil, err
		}
		bookID := bookIDs[(i-1)%len(bookIDs)]
		first := seedFirstNames[(i-1)%len(seedFirstNames)]
		last := seedLastNames[((i-1)/len(seedFirstNames)+rng.IntN(len(seedLastNames)))%len(seedLastNames)]
		org := seedCompanies[(i-1)%len(seedCompanies)]
		title := seedJobTitles[(i-1)%len(seedJobTitles)]
		city := seedCities[(i-1)%len(seedCities)]
		emailAddr := fmt.Sprintf("%s.%s.%d@%s.example.test",
			strings.ToLower(first),
			strings.ToLower(strings.ReplaceAll(last, "'", "")),
			i,
			strings.ToLower(strings.Fields(org)[0]))
		if i <= len(mailSenders) {
			sender := mailSenders[i-1]
			first = sender.FirstName
			last = sender.LastName
			emailAddr = sender.Email
		}
		phone := fmt.Sprintf("+1-555-%03d-%04d", 100+(i%899), (i*37)%10000)
		note := fmt.Sprintf("Reference contact ref-contact-%04d at %s (%s).", i, org, title)

		details := []contacts.Detail{
			{Line: -1, Kind: "EMAIL", Label: "work", Value: emailAddr},
			{Line: -1, Kind: "TEL", Label: "mobile", Value: phone},
			{Line: -1, Kind: "TITLE", Value: title},
			{Line: -1, Kind: "NOTE", Value: note},
			{
				Line:  -1,
				Kind:  "ADR",
				Label: "work",
				Address: &contacts.Address{
					Street:     fmt.Sprintf("%d Market Street", 100+(i%900)),
					Locality:   city.city,
					Region:     city.region,
					PostalCode: city.postal,
					Country:    city.country,
				},
			},
		}
		if i%5 == 0 {
			// Populate ~20% with birthdays so the Birthdays Calendar has entries too.
			birthYear := 1968 + (i % 35)
			birthDay := time.Date(birthYear, time.Month(1+(i%12)), 1+(i%28), 0, 0, 0, 0, time.UTC)
			details = append(details, contacts.Detail{
				Line:  -1,
				Kind:  "BDAY",
				Value: birthDay.Format(time.DateOnly),
			})
		}

		uid := fmt.Sprintf("seed-cnt-%d-%05d@outpost.example.test", seed, i)
		card, err := contacts.Patch(contacts.NewCard(uid), contacts.Edit{
			FirstName:    &first,
			LastName:     &last,
			Organization: &org,
			Details:      details,
		})
		if err != nil {
			return nil, fmt.Errorf("build vCard #%d: %w", i, err)
		}
		fields, _ := contacts.Project(card)
		batch = append(batch, preparedContact{
			id:     contactID,
			bookID: bookID,
			uid:    uid,
			fields: fields,
			card:   card,
		})
		createdContactIDs = append(createdContactIDs, contactID)

		gIdx := (i - 1) % len(seedGroupNames)
		gk := groupKey{bookID: bookID, groupIdx: gIdx}
		groupMembers[gk] = append(groupMembers[gk], uid)

		if len(batch) >= dbSeedBatchSize {
			if err := flush(); err != nil {
				return nil, err
			}
		}
	}
	if err := flush(); err != nil {
		return nil, err
	}

	// Create Contact Groups and refresh contact_search_group_names in FTS5.
	if err := store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		for _, bookID := range bookIDs {
			var refreshedUIDs []string
			for gIdx, groupName := range seedGroupNames {
				members := groupMembers[groupKey{bookID: bookID, groupIdx: gIdx}]
				if len(members) == 0 {
					continue
				}
				groupID, err := id.New(id.PrefixContactGroup)
				if err != nil {
					return err
				}
				groupUID := fmt.Sprintf("seed-grp-%d-%s-%d@outpost.example.test", seed, bookID, gIdx)
				card := contacts.NewGroupCard(groupUID, groupName)
				card = contacts.EditGroupCard(card, nil, members, nil)
				row, err := q.CreateContactGroup(ctx, sqlcgen.CreateContactGroupParams{
					ID:            groupID,
					WorkspaceID:   workspaceID,
					AddressBookID: bookID,
					Uid:           groupUID,
					Name:          groupName,
					Card:          card,
					DavName:       sql.NullString{String: groupID + ".vcf", Valid: true},
				})
				if errors.Is(err, sql.ErrNoRows) {
					continue
				}
				if err != nil {
					return err
				}
				for _, mUID := range members {
					if err := q.InsertContactGroupMember(ctx, sqlcgen.InsertContactGroupMemberParams{
						GroupID:   row.ID,
						MemberUid: mUID,
					}); err != nil {
						return err
					}
					refreshedUIDs = append(refreshedUIDs, mUID)
				}
				if _, err := wsync.AppendChangeTx(ctx, q, clock.RealClock{}, wsync.AppendInput{
					WorkspaceID:  workspaceID,
					Pillar:       "contacts",
					ResourceType: "contact_group",
					ResourceID:   row.ID,
					ParentID:     row.AddressBookID,
					ETag:         fmt.Sprintf(`"%s:%d"`, row.ID, row.Version),
					Op:           wsync.OpUpsert,
				}); err != nil {
					return err
				}
			}
			if len(refreshedUIDs) > 0 {
				if err := db.RefreshContactSearchGroups(ctx, q, workspaceID, bookID, refreshedUIDs); err != nil {
					return err
				}
			}
		}
		_ = now
		return nil
	}); err != nil {
		return nil, err
	}
	return createdContactIDs, nil
}

func createUniqueAddressBook(ctx context.Context, q *sqlcgen.Queries, workspaceID, bookID, name, baseSlug string) (sqlcgen.AddressBook, error) {
	slug := baseSlug
	for suffix := 2; ; suffix++ {
		row, err := q.CreateAddressBook(ctx, sqlcgen.CreateAddressBookParams{
			ID:          bookID,
			WorkspaceID: workspaceID,
			Name:        name,
			Slug:        slug,
		})
		if !errors.Is(err, sql.ErrNoRows) {
			return row, err
		}
		slug = baseSlug + "-" + strconv.Itoa(suffix)
	}
}
