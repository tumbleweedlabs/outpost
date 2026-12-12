package contacts_test

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"image"
	"image/color"
	"image/png"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/contacts"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/httpx"
	"github.com/tumbleweedlabs/outpost/internal/id"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

type outboxCall struct {
	op         string
	bookID     string
	resourceID string
}

type recordingOutbox struct {
	mu              sync.Mutex
	calls           []outboxCall
	contactUpsert   error
	contactDelete   error
	groupUpsert     error
	groupDelete     error
	failContactHook func(sqlcgen.Contact) error
}

func (o *recordingOutbox) OnContactUpsertTx(_ context.Context, _ *sqlcgen.Queries, c sqlcgen.Contact) error {
	o.mu.Lock()
	defer o.mu.Unlock()
	o.calls = append(o.calls, outboxCall{op: "contact_upsert", bookID: c.AddressBookID, resourceID: c.ID})
	if o.failContactHook != nil {
		return o.failContactHook(c)
	}
	return o.contactUpsert
}

func (o *recordingOutbox) OnContactDeleteTx(_ context.Context, _ *sqlcgen.Queries, c sqlcgen.Contact) error {
	o.mu.Lock()
	defer o.mu.Unlock()
	o.calls = append(o.calls, outboxCall{op: "contact_delete", bookID: c.AddressBookID, resourceID: c.ID})
	return o.contactDelete
}

func (o *recordingOutbox) HasPendingContactDeleteTx(context.Context, *sqlcgen.Queries, string, string, string) (bool, error) {
	return false, nil
}

func (o *recordingOutbox) OnGroupUpsertTx(_ context.Context, _ *sqlcgen.Queries, g sqlcgen.ContactGroup) error {
	o.mu.Lock()
	defer o.mu.Unlock()
	o.calls = append(o.calls, outboxCall{op: "group_upsert", bookID: g.AddressBookID, resourceID: g.ID})
	return o.groupUpsert
}

func (o *recordingOutbox) OnGroupDeleteTx(_ context.Context, _ *sqlcgen.Queries, g sqlcgen.ContactGroup) error {
	o.mu.Lock()
	defer o.mu.Unlock()
	o.calls = append(o.calls, outboxCall{op: "group_delete", bookID: g.AddressBookID, resourceID: g.ID})
	return o.groupDelete
}

func (o *recordingOutbox) reset() {
	o.mu.Lock()
	defer o.mu.Unlock()
	o.calls = nil
	o.contactUpsert = nil
	o.contactDelete = nil
	o.groupUpsert = nil
	o.groupDelete = nil
	o.failContactHook = nil
}

func (o *recordingOutbox) snapshot() []outboxCall {
	o.mu.Lock()
	defer o.mu.Unlock()
	return append([]outboxCall(nil), o.calls...)
}

type enqueuedJob struct {
	id          string
	workspaceID string
	kind        string
	payload     []byte
}

type fakeJobQueue struct {
	mu       sync.Mutex
	handlers map[string]func(ctx context.Context, run contacts.ImportJobRun) error
	enqueued []enqueuedJob
}

func newFakeJobQueue() *fakeJobQueue {
	return &fakeJobQueue{handlers: map[string]func(ctx context.Context, run contacts.ImportJobRun) error{}}
}

func (q *fakeJobQueue) EnqueueImportTx(_ context.Context, _ *sqlcgen.Queries, workspaceID, kind string, payload []byte) (string, error) {
	q.mu.Lock()
	defer q.mu.Unlock()
	jobID, err := id.New(id.PrefixJob)
	if err != nil {
		return "", err
	}
	q.enqueued = append(q.enqueued, enqueuedJob{
		id:          jobID,
		workspaceID: workspaceID,
		kind:        kind,
		payload:     append([]byte(nil), payload...),
	})
	return jobID, nil
}

func (q *fakeJobQueue) RegisterImportJob(kind string, fn func(ctx context.Context, run contacts.ImportJobRun) error) error {
	q.mu.Lock()
	defer q.mu.Unlock()
	q.handlers[kind] = fn
	return nil
}

type fakeJobRun struct {
	workspaceID  string
	payload      []byte
	progress     [][]byte
	completed    []byte
	progressErr  error
	completeErr  error
	completedRun bool
}

func (r *fakeJobRun) WorkspaceID() string { return r.workspaceID }
func (r *fakeJobRun) Payload() []byte     { return r.payload }

func (r *fakeJobRun) UpdateProgress(_ context.Context, progress []byte) error {
	if r.progressErr != nil {
		return r.progressErr
	}
	r.progress = append(r.progress, append([]byte(nil), progress...))
	return nil
}

func (r *fakeJobRun) CompleteTx(_ context.Context, _ *sqlcgen.Queries, progress []byte) error {
	if r.completeErr != nil {
		return r.completeErr
	}
	r.completed = append([]byte(nil), progress...)
	r.completedRun = true
	return nil
}

type testHarness struct {
	store     *db.Store
	clk       *clock.FakeClock
	outbox    *recordingOutbox
	jobs      *fakeJobQueue
	svc       *contacts.Service
	principal *authctx.Principal

	mu      sync.Mutex
	changes []wsync.Change
}

func newHarness(t *testing.T) *testHarness {
	t.Helper()
	ctx := t.Context()
	clk := clock.NewFake(time.Date(2026, 12, 5, 12, 0, 0, 0, time.UTC))
	store, err := db.Open(ctx, db.OpenOptions{
		DataDir: t.TempDir(),
		Clock:   clk,
	})
	if err != nil {
		t.Fatalf("db.Open: %v", err)
	}
	t.Cleanup(func() { _ = store.Close() })
	if err := store.Migrate(ctx); err != nil {
		t.Fatalf("store.Migrate: %v", err)
	}

	h := &testHarness{
		store:  store,
		clk:    clk,
		outbox: &recordingOutbox{},
		jobs:   newFakeJobQueue(),
	}

	svc, err := contacts.NewService(contacts.Options{
		Store:  store,
		Jobs:   h.jobs,
		Clock:  clk,
		Logger: nil,
		AuthorizeMutation: func(_ context.Context, _ *sqlcgen.Queries, p *authctx.Principal, _, _ bool) error {
			if p == nil {
				return authctx.ErrUnauthenticated
			}
			return nil
		},
		ProviderOutbox: h.outbox,
		OnWorkspaceChange: func(ch wsync.Change) {
			h.mu.Lock()
			defer h.mu.Unlock()
			h.changes = append(h.changes, ch)
		},
	})
	if err != nil {
		t.Fatalf("contacts.NewService: %v", err)
	}
	if err := svc.RegisterJobs(); err != nil {
		t.Fatalf("svc.RegisterJobs: %v", err)
	}
	h.svc = svc
	h.principal = h.seedWorkspace(t, "alice")
	return h
}

func (h *testHarness) seedWorkspace(t *testing.T, username string) *authctx.Principal {
	t.Helper()
	ctx := t.Context()
	userID := id.MustNew(id.PrefixUser)
	wsID := "ws_" + strings.TrimPrefix(userID, "usr_")
	now := db.FormatTime(h.clk.Now().UTC())
	if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if _, err := q.InsertUser(ctx, sqlcgen.InsertUserParams{
			ID:           userID,
			Email:        username + "@example.com",
			Username:     username,
			DisplayName:  strings.ToUpper(username[:1]) + username[1:],
			PasswordHash: sql.NullString{String: "hash", Valid: true},
			IsAdmin:      0,
			Status:       "active",
			StorageSlug:  username,
			CreatedAt:    now,
			UpdatedAt:    now,
		}); err != nil {
			return err
		}
		_, err := q.InsertWorkspace(ctx, sqlcgen.InsertWorkspaceParams{
			ID:        wsID,
			UserID:    userID,
			CreatedAt: now,
		})
		return err
	}); err != nil {
		t.Fatalf("seed workspace %s: %v", username, err)
	}
	return &authctx.Principal{
		UserID:      userID,
		WorkspaceID: wsID,
		AuthKind:    authctx.AuthKindSession,
	}
}

func (h *testHarness) resetChanges() {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.changes = nil
}

func (h *testHarness) snapshotChanges() []wsync.Change {
	h.mu.Lock()
	defer h.mu.Unlock()
	return append([]wsync.Change(nil), h.changes...)
}

func (h *testHarness) createBook(t *testing.T, p *authctx.Principal, name string) sqlcgen.AddressBook {
	t.Helper()
	var row sqlcgen.AddressBook
	if err := h.store.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		row, err = h.svc.CreateAddressBookTx(ctx, q, contacts.OriginUser(p.UserID), p.WorkspaceID, "", name)
		return err
	}); err != nil {
		t.Fatalf("CreateAddressBookTx(%q): %v", name, err)
	}
	return row
}

func (h *testHarness) createSyncedBook(t *testing.T, p *authctx.Principal, kind, name string, readOnly bool) sqlcgen.AddressBook {
	t.Helper()
	connID := id.MustNew(id.PrefixSyncConnection)
	bookID := id.MustNew(id.PrefixAddressBook)
	var row sqlcgen.AddressBook
	if err := h.store.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := q.CreateSyncConnection(ctx, sqlcgen.CreateSyncConnectionParams{
			ID:          connID,
			WorkspaceID: p.WorkspaceID,
			Kind:        kind,
		}); err != nil {
			return err
		}
		var err error
		row, err = h.svc.CreateAddressBookTx(ctx, q, contacts.OriginProviderMirror(), p.WorkspaceID, bookID, name)
		if err != nil {
			return err
		}
		row, err = q.LinkDAVAddressBook(ctx, sqlcgen.LinkDAVAddressBookParams{
			WorkspaceID:  p.WorkspaceID,
			ID:           bookID,
			ConnectionID: sql.NullString{String: connID, Valid: true},
			ReadOnly:     readOnly,
		})
		return err
	}); err != nil {
		t.Fatalf("createSyncedBook: %v", err)
	}
	return row
}

func (h *testHarness) createContact(t *testing.T, p *authctx.Principal, bookID string, edit contacts.Edit) sqlcgen.Contact {
	t.Helper()
	var row sqlcgen.Contact
	if err := h.store.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		row, err = h.svc.CreateContactTx(ctx, q, contacts.OriginUser(p.UserID), p.WorkspaceID, bookID, edit)
		return err
	}); err != nil {
		t.Fatalf("CreateContactTx: %v", err)
	}
	return row
}

func (h *testHarness) createGroup(t *testing.T, p *authctx.Principal, bookID string, req contacts.GroupCreate) sqlcgen.ContactGroup {
	t.Helper()
	var row sqlcgen.ContactGroup
	if err := h.store.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		row, err = h.svc.CreateContactGroupTx(ctx, q, contacts.OriginUser(p.UserID), p.WorkspaceID, bookID, req)
		return err
	}); err != nil {
		t.Fatalf("CreateContactGroupTx: %v", err)
	}
	return row
}

func strPtr(s string) *string { return &s }

func assertProblemCode(t *testing.T, err error, wantStatus int, wantCode string) *httpx.Problem {
	t.Helper()
	if err == nil {
		t.Fatalf("expected Problem %d/%s, got nil", wantStatus, wantCode)
	}
	var p *httpx.Problem
	if !errors.As(err, &p) {
		t.Fatalf("expected *httpx.Problem, got %T: %v", err, err)
	}
	if p.Status != wantStatus || p.Code != wantCode {
		t.Fatalf("Problem = %d/%s (%s), want %d/%s", p.Status, p.Code, p.Detail, wantStatus, wantCode)
	}
	return p
}

func squarePNGDataURI(t *testing.T) string {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, 8, 8))
	for y := 0; y < 8; y++ {
		for x := 0; x < 8; x++ {
			img.Set(x, y, color.RGBA{R: 40, G: 120, B: 200, A: 255})
		}
	}
	var buf bytes.Buffer
	if err := png.Encode(&buf, img); err != nil {
		t.Fatalf("encode png: %v", err)
	}
	return "data:image/png;base64," + base64.StdEncoding.EncodeToString(buf.Bytes())
}

func TestNewServiceValidatesRequiredOptions(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	store, err := db.Open(ctx, db.OpenOptions{DataDir: t.TempDir()})
	if err != nil {
		t.Fatalf("db.Open: %v", err)
	}
	t.Cleanup(func() { _ = store.Close() })

	validOpts := func() contacts.Options {
		return contacts.Options{
			Store:             store,
			Jobs:              newFakeJobQueue(),
			AuthorizeMutation: func(context.Context, *sqlcgen.Queries, *authctx.Principal, bool, bool) error { return nil },
			ProviderOutbox:    contacts.NopProviderOutbox{},
			OnWorkspaceChange: func(wsync.Change) {},
		}
	}

	cases := []struct {
		name   string
		mutate func(*contacts.Options)
	}{
		{"missing store", func(o *contacts.Options) { o.Store = nil }},
		{"missing job queue", func(o *contacts.Options) { o.Jobs = nil }},
		{"missing authorize callback", func(o *contacts.Options) { o.AuthorizeMutation = nil }},
		{"missing provider outbox", func(o *contacts.Options) { o.ProviderOutbox = nil }},
		{"missing workspace change callback", func(o *contacts.Options) { o.OnWorkspaceChange = nil }},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			opts := validOpts()
			tc.mutate(&opts)
			if _, err := contacts.NewService(opts); err == nil {
				t.Fatalf("NewService(%s) succeeded, want error", tc.name)
			}
		})
	}

	svc, err := contacts.NewService(validOpts())
	if err != nil {
		t.Fatalf("NewService(valid) error = %v", err)
	}
	if svc.Store() != store || svc.Clock() == nil {
		t.Fatalf("unexpected defaults: store=%v clock=%v", svc.Store(), svc.Clock())
	}
}

func TestWriteOriginValidationRejectsZeroAndMalformedOrigins(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	ctx := t.Context()
	p := h.principal
	book := h.createBook(t, p, "Personal")
	contact := h.createContact(t, p, book.ID, contacts.Edit{FirstName: strPtr("Ada"), LastName: strPtr("Lovelace")})
	group := h.createGroup(t, p, book.ID, contacts.GroupCreate{Name: "Engineers"})

	h.outbox.reset()
	h.resetChanges()

	badOrigins := []contacts.Origin{
		{},
		contacts.OriginUser(""),
		contacts.OriginUser("   "),
	}
	for _, origin := range badOrigins {
		if !errors.Is(origin.Validate(), contacts.ErrInvalidOrigin) {
			t.Fatalf("Origin(%+v).Validate() = %v, want ErrInvalidOrigin", origin, origin.Validate())
		}
		if _, err := h.svc.RenameAddressBook(ctx, p, origin, book.ID, "Renamed"); !errors.Is(err, contacts.ErrInvalidOrigin) {
			t.Fatalf("RenameAddressBook(bad origin) = %v, want ErrInvalidOrigin", err)
		}
		if err := h.svc.DeleteAddressBook(ctx, p, origin, book.ID); !errors.Is(err, contacts.ErrInvalidOrigin) {
			t.Fatalf("DeleteAddressBook(bad origin) = %v, want ErrInvalidOrigin", err)
		}
		if _, err := h.svc.EditContact(ctx, p, origin, contact.ID, contacts.ContactETag(contact.ID, contact.Version), contacts.Edit{FirstName: strPtr("Grace")}); !errors.Is(err, contacts.ErrInvalidOrigin) {
			t.Fatalf("EditContact(bad origin) = %v, want ErrInvalidOrigin", err)
		}
		if err := h.svc.DeleteContact(ctx, p, origin, contact.ID, contacts.ContactETag(contact.ID, contact.Version)); !errors.Is(err, contacts.ErrInvalidOrigin) {
			t.Fatalf("DeleteContact(bad origin) = %v, want ErrInvalidOrigin", err)
		}
		if _, err := h.svc.EditContactGroup(ctx, p, origin, group.ID, contacts.GroupETag(group.ID, group.Version), contacts.GroupEdit{Name: strPtr("Team")}); !errors.Is(err, contacts.ErrInvalidOrigin) {
			t.Fatalf("EditContactGroup(bad origin) = %v, want ErrInvalidOrigin", err)
		}
		if err := h.svc.DeleteContactGroup(ctx, p, origin, group.ID, contacts.GroupETag(group.ID, group.Version)); !errors.Is(err, contacts.ErrInvalidOrigin) {
			t.Fatalf("DeleteContactGroup(bad origin) = %v, want ErrInvalidOrigin", err)
		}
		if _, err := h.svc.BulkAction(ctx, p, origin, book.ID, contacts.BulkActionRequest{
			Action:   "delete",
			Contacts: []contacts.BulkSelection{{ID: contact.ID, IfMatch: contacts.ContactETag(contact.ID, contact.Version)}},
		}); !errors.Is(err, contacts.ErrInvalidOrigin) {
			t.Fatalf("BulkAction(bad origin) = %v, want ErrInvalidOrigin", err)
		}
		if _, err := h.svc.MergeContacts(ctx, p, origin, book.ID, contacts.MergeRequest{
			SurvivorID: contact.ID, Confirmed: true,
			Contacts: []contacts.MergeSelection{{ID: contact.ID, IfMatch: contacts.ContactETag(contact.ID, contact.Version)}},
		}); !errors.Is(err, contacts.ErrInvalidOrigin) {
			t.Fatalf("MergeContacts(bad origin) = %v, want ErrInvalidOrigin", err)
		}

		// Tx-level writers must also reject bad origins.
		err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			if _, err := h.svc.CreateAddressBookTx(ctx, q, origin, p.WorkspaceID, "", "Bad"); !errors.Is(err, contacts.ErrInvalidOrigin) {
				t.Fatalf("CreateAddressBookTx = %v, want ErrInvalidOrigin", err)
			}
			if _, err := h.svc.CreateContactTx(ctx, q, origin, p.WorkspaceID, book.ID, contacts.Edit{FirstName: strPtr("X")}); !errors.Is(err, contacts.ErrInvalidOrigin) {
				t.Fatalf("CreateContactTx = %v, want ErrInvalidOrigin", err)
			}
			if _, err := h.svc.InsertContactTx(ctx, q, origin, p.WorkspaceID, book.ID, id.MustNew(id.PrefixContact), "u1", "", contacts.NewCard("u1")); !errors.Is(err, contacts.ErrInvalidOrigin) {
				t.Fatalf("InsertContactTx = %v, want ErrInvalidOrigin", err)
			}
			if _, err := h.svc.ReplaceContactTx(ctx, q, origin, contact, contact.Card); !errors.Is(err, contacts.ErrInvalidOrigin) {
				t.Fatalf("ReplaceContactTx = %v, want ErrInvalidOrigin", err)
			}
			if err := h.svc.DeleteContactTx(ctx, q, origin, contact); !errors.Is(err, contacts.ErrInvalidOrigin) {
				t.Fatalf("DeleteContactTx = %v, want ErrInvalidOrigin", err)
			}
			if _, err := h.svc.CreateContactGroupTx(ctx, q, origin, p.WorkspaceID, book.ID, contacts.GroupCreate{Name: "G2"}); !errors.Is(err, contacts.ErrInvalidOrigin) {
				t.Fatalf("CreateContactGroupTx = %v, want ErrInvalidOrigin", err)
			}
			if _, err := h.svc.InsertContactGroupTx(ctx, q, origin, p.WorkspaceID, book.ID, id.MustNew(id.PrefixContactGroup), "", contacts.NewGroupCard("g1", "G"), contacts.GroupCard{UID: "g1", Name: "G"}); !errors.Is(err, contacts.ErrInvalidOrigin) {
				t.Fatalf("InsertContactGroupTx = %v, want ErrInvalidOrigin", err)
			}
			if _, err := h.svc.UpdateContactGroupTx(ctx, q, origin, group, "G", group.Card, nil, nil); !errors.Is(err, contacts.ErrInvalidOrigin) {
				t.Fatalf("UpdateContactGroupTx = %v, want ErrInvalidOrigin", err)
			}
			if err := h.svc.DeleteContactGroupTx(ctx, q, origin, group); !errors.Is(err, contacts.ErrInvalidOrigin) {
				t.Fatalf("DeleteContactGroupTx = %v, want ErrInvalidOrigin", err)
			}
			if _, err := h.svc.SetAddressBookDAVExposedTx(ctx, q, origin, p.WorkspaceID, book.ID, false); !errors.Is(err, contacts.ErrInvalidOrigin) {
				t.Fatalf("SetAddressBookDAVExposedTx = %v, want ErrInvalidOrigin", err)
			}
			if _, err := h.svc.StartImportTx(ctx, q, origin, p.WorkspaceID, contacts.StartImportRequest{
				ImportSource: contacts.ImportSource{AddressBookID: book.ID, VCard: contact.Card},
			}); !errors.Is(err, contacts.ErrInvalidOrigin) {
				t.Fatalf("StartImportTx = %v, want ErrInvalidOrigin", err)
			}
			return nil
		})
		if err != nil {
			t.Fatalf("WriteTx: %v", err)
		}
	}

	// Mirror-only operations reject non-mirror origins (including OriginRepair).
	err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := h.svc.SetAddressBookReadOnlyTx(ctx, q, contacts.OriginUser(p.UserID), p.WorkspaceID, book.ID, true); !errors.Is(err, contacts.ErrInvalidOrigin) {
			t.Fatalf("SetAddressBookReadOnlyTx(User) = %v, want ErrInvalidOrigin", err)
		}
		if err := h.svc.SetAddressBookReadOnlyTx(ctx, q, contacts.OriginRepair(), p.WorkspaceID, book.ID, true); !errors.Is(err, contacts.ErrInvalidOrigin) {
			t.Fatalf("SetAddressBookReadOnlyTx(Repair) = %v, want ErrInvalidOrigin", err)
		}
		if err := h.svc.DetachSyncedAddressBookTx(ctx, q, contacts.OriginDAV(), p.WorkspaceID, book.ID); !errors.Is(err, contacts.ErrInvalidOrigin) {
			t.Fatalf("DetachSyncedAddressBookTx(DAV) = %v, want ErrInvalidOrigin", err)
		}
		if err := h.svc.DetachSyncedAddressBookTx(ctx, q, contacts.OriginRepair(), p.WorkspaceID, book.ID); !errors.Is(err, contacts.ErrInvalidOrigin) {
			t.Fatalf("DetachSyncedAddressBookTx(Repair) = %v, want ErrInvalidOrigin", err)
		}
		return nil
	})
	if err != nil {
		t.Fatalf("WriteTx mirror-only checks: %v", err)
	}

	if got := len(h.outbox.snapshot()); got != 0 {
		t.Fatalf("outbox calls after rejected origins = %d, want 0", got)
	}
	if got := len(h.snapshotChanges()); got != 0 {
		t.Fatalf("workspace changes after rejected origins = %d, want 0", got)
	}
}

func TestOriginRepairCapabilitiesAndReadOnlyBookWrites(t *testing.T) {
	t.Parallel()
	origin := contacts.OriginRepair()
	if err := origin.Validate(); err != nil {
		t.Fatalf("OriginRepair().Validate() = %v, want nil", err)
	}
	if origin.Kind() != contacts.OriginKindRepair {
		t.Fatalf("OriginRepair().Kind() = %v, want OriginKindRepair", origin.Kind())
	}
	if origin.PushesToProvider() {
		t.Fatal("OriginRepair().PushesToProvider() = true, want false")
	}
	if !origin.AllowsReadOnlyAddressBook() {
		t.Fatal("OriginRepair().AllowsReadOnlyAddressBook() = false, want true")
	}
	if origin.UpdatesGroupMembershipsOnDelete() {
		t.Fatal("OriginRepair().UpdatesGroupMembershipsOnDelete() = true, want false")
	}
	if origin.TrashesOnDelete() {
		t.Fatal("OriginRepair().TrashesOnDelete() = true, want false")
	}

	h := newHarness(t)
	ctx := t.Context()
	p := h.principal
	book := h.createBook(t, p, "Read-Only Mirror")
	person := h.createContact(t, p, book.ID, contacts.Edit{FirstName: strPtr("Ada")})
	group := h.createGroup(t, p, book.ID, contacts.GroupCreate{Name: "Team"})
	if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		return h.svc.SetAddressBookReadOnlyTx(ctx, q, contacts.OriginProviderMirror(), p.WorkspaceID, book.ID, true)
	}); err != nil {
		t.Fatalf("mark read-only: %v", err)
	}
	h.outbox.reset()
	h.resetChanges()

	var updatedPerson sqlcgen.Contact
	var updatedGroup sqlcgen.ContactGroup
	if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		updatedPerson, err = h.svc.ReplaceContactTx(ctx, q, origin, person, strings.Replace(person.Card, "FN:Ada", "FN:Ada Repaired", 1))
		if err != nil {
			return err
		}
		updatedGroup, err = h.svc.UpdateContactGroupTx(ctx, q, origin, group, group.Name, strings.Replace(group.Card, "FN:Team", "FN:Team Repaired", 1), nil, nil)
		return err
	}); err != nil {
		t.Fatalf("OriginRepair writes on read-only book failed: %v", err)
	}
	if updatedPerson.Version != person.Version+1 {
		t.Fatalf("person version = %d, want %d", updatedPerson.Version, person.Version+1)
	}
	if updatedGroup.Version != group.Version+1 {
		t.Fatalf("group version = %d, want %d", updatedGroup.Version, group.Version+1)
	}
	if got := len(h.outbox.snapshot()); got != 0 {
		t.Fatalf("outbox calls for OriginRepair = %d, want 0", got)
	}
	if got := len(h.snapshotChanges()); got != 2 {
		t.Fatalf("workspace changes for OriginRepair = %d, want 2", got)
	}

	// OriginRepair must not get ProviderMirror bypasses on Address Book lifecycle mutations.
	const connID = "syc_00000000-0000-7000-8000-000000000066"
	if _, err := h.store.Writer().ExecContext(ctx,
		`INSERT INTO sync_connections (id, workspace_id, kind, state) VALUES (?, ?, 'google', 'ready')`, connID, p.WorkspaceID); err != nil {
		t.Fatalf("seed sync connection: %v", err)
	}
	if _, err := h.store.Writer().ExecContext(ctx,
		`UPDATE address_books SET sync_connection_id = ? WHERE id = ?`, connID, book.ID); err != nil {
		t.Fatalf("link synced book: %v", err)
	}
	if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if _, err := h.svc.CreateAddressBookTx(ctx, q, origin, p.WorkspaceID, "", "   "); err == nil {
			t.Fatal("CreateAddressBookTx(OriginRepair, blank name) succeeded, want validation error")
		}
		if _, err := h.svc.RenameAddressBookTx(ctx, q, origin, p.WorkspaceID, book.ID, "Renamed"); err == nil {
			t.Fatal("RenameAddressBookTx(OriginRepair, synced book) succeeded, want error")
		}
		if err := h.svc.DeleteAddressBookTx(ctx, q, origin, p.WorkspaceID, book.ID); err == nil {
			t.Fatal("DeleteAddressBookTx(OriginRepair, synced book) succeeded, want error")
		}
		if _, err := h.svc.SetAddressBookDAVExposedTx(ctx, q, origin, p.WorkspaceID, "abk_00000000-0000-7000-8000-000000000000", true); err == nil {
			t.Fatal("SetAddressBookDAVExposedTx(OriginRepair, missing book) succeeded, want not-found error")
		}
		return nil
	}); err != nil {
		t.Fatalf("WriteTx address book lifecycle checks: %v", err)
	}
}

func TestSingleTransactionAtomicityOnOutboxFailure(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	ctx := t.Context()
	p := h.principal
	book := h.createBook(t, p, "Work")
	h.outbox.reset()
	h.resetChanges()

	countWorkspaceChanges := func(t *testing.T) int {
		t.Helper()
		var n int
		if err := h.store.Reader().QueryRowContext(ctx, `SELECT COUNT(*) FROM workspace_changes WHERE workspace_id = ?`, p.WorkspaceID).Scan(&n); err != nil {
			t.Fatalf("count workspace_changes: %v", err)
		}
		return n
	}
	baseChanges := countWorkspaceChanges(t)

	// Fail Contact insert outbox -> row, workspace_changes, callback, and FTS5 all roll back.
	h.outbox.contactUpsert = errors.New("outbox boom")
	err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		_, err := h.svc.CreateContactTx(ctx, q, contacts.OriginUser(p.UserID), p.WorkspaceID, book.ID, contacts.Edit{
			FirstName: strPtr("Rollback"), LastName: strPtr("Person"),
		})
		return err
	})
	if err == nil {
		t.Fatal("expected error from failing outbox, got nil")
	}
	if got := len(h.snapshotChanges()); got != 0 {
		t.Fatalf("post-commit callbacks fired on rollback: %d", got)
	}
	if got := countWorkspaceChanges(t); got != baseChanges {
		t.Fatalf("workspace_changes count after rolled-back contact insert = %d, want %d", got, baseChanges)
	}
	page, err := h.svc.ListContacts(ctx, p.WorkspaceID, contacts.ListContactsParams{AddressBookID: book.ID, Sort: "first", Limit: 50})
	if err != nil || len(page.Items) != 0 {
		t.Fatalf("ListContacts after rollback = %+v, err=%v; want 0 items", page.Items, err)
	}
	searchRes, err := h.svc.Search(ctx, p.WorkspaceID, contacts.SearchParams{Query: "Rollback", Limit: 10})
	if err != nil || searchRes.TotalCount != 0 {
		t.Fatalf("Search after rollback = %+v, err=%v; want 0 hits", searchRes, err)
	}

	// Succeed Contact create -> row, outbox, workspace_changes, and FTS5 all commit together.
	h.outbox.reset()
	created := h.createContact(t, p, book.ID, contacts.Edit{
		FirstName: strPtr("Committed"), LastName: strPtr("Person"),
	})
	if calls := h.outbox.snapshot(); len(calls) != 1 || calls[0].op != "contact_upsert" || calls[0].resourceID != created.ID {
		t.Fatalf("outbox calls = %+v, want 1 contact_upsert", calls)
	}
	if changes := h.snapshotChanges(); len(changes) != 1 || changes[0].Pillar != "contacts" || changes[0].ResourceType != "contact" || changes[0].ResourceID != created.ID {
		t.Fatalf("workspace changes = %+v, want 1 contact upsert", changes)
	}
	afterCommitChanges := countWorkspaceChanges(t)
	if afterCommitChanges != baseChanges+1 {
		t.Fatalf("workspace_changes count after commit = %d, want %d", afterCommitChanges, baseChanges+1)
	}
	searchRes, err = h.svc.Search(ctx, p.WorkspaceID, contacts.SearchParams{Query: "Committed", Limit: 10})
	if err != nil || searchRes.TotalCount != 1 || searchRes.Items[0].ID != created.ID {
		t.Fatalf("Search after commit = %+v, err=%v", searchRes, err)
	}

	// Fail Group insert outbox -> rolls back group + memberships + workspace_changes.
	h.outbox.reset()
	h.resetChanges()
	h.outbox.groupUpsert = errors.New("group outbox boom")
	err = h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		_, err := h.svc.CreateContactGroupTx(ctx, q, contacts.OriginUser(p.UserID), p.WorkspaceID, book.ID, contacts.GroupCreate{Name: "FailingGroup"})
		return err
	})
	if err == nil {
		t.Fatal("expected group outbox error, got nil")
	}
	if got := len(h.snapshotChanges()); got != 0 {
		t.Fatalf("group rollback fired callbacks: %d", got)
	}
	if got := countWorkspaceChanges(t); got != afterCommitChanges {
		t.Fatalf("workspace_changes count after rolled-back group insert = %d, want %d", got, afterCommitChanges)
	}
	groups, err := h.svc.ListContactGroups(ctx, p.WorkspaceID, book.ID, "", 50)
	if err != nil || len(groups.Items) != 0 {
		t.Fatalf("ListContactGroups after rollback = %+v, err=%v; want 0", groups.Items, err)
	}

	// Fail Contact delete outbox -> contact survives, workspace_changes unchanged, and remains searchable.
	h.outbox.reset()
	h.resetChanges()
	h.outbox.contactDelete = errors.New("delete outbox boom")
	if err := h.svc.DeleteContact(ctx, p, contacts.OriginUser(p.UserID), created.ID, contacts.ContactETag(created.ID, created.Version)); err == nil {
		t.Fatal("expected delete outbox error, got nil")
	}
	if got := countWorkspaceChanges(t); got != afterCommitChanges {
		t.Fatalf("workspace_changes count after rolled-back contact delete = %d, want %d", got, afterCommitChanges)
	}
	if _, err := h.svc.GetContact(ctx, p.WorkspaceID, created.ID); err != nil {
		t.Fatalf("contact disappeared after failed delete: %v", err)
	}
}

func TestOriginProviderMirrorSkipsOutboxAndAllowsReadOnlyBook(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	ctx := t.Context()
	p := h.principal

	roBook := h.createSyncedBook(t, p, "carddav", "Company Directory", true)
	h.outbox.reset()
	h.resetChanges()

	// User and DAV writes are rejected on a read-only Address Book.
	err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		_, err := h.svc.CreateContactTx(ctx, q, contacts.OriginUser(p.UserID), p.WorkspaceID, roBook.ID, contacts.Edit{FirstName: strPtr("Blocked")})
		return err
	})
	assertProblemCode(t, err, 403, "read_only_address_book")

	// User cannot rename or delete a synced Address Book.
	_, err = h.svc.RenameAddressBook(ctx, p, contacts.OriginUser(p.UserID), roBook.ID, "Hijack")
	assertProblemCode(t, err, 409, "synced_address_book")
	err = h.svc.DeleteAddressBook(ctx, p, contacts.OriginUser(p.UserID), roBook.ID)
	assertProblemCode(t, err, 409, "synced_address_book")

	// ProviderMirror writes succeed on a read-only Address Book and never enqueue outbox pushes.
	cardID := id.MustNew(id.PrefixContact)
	uid := "mirror-uid-1"
	rawCard := "BEGIN:VCARD\r\nVERSION:3.0\r\nUID:" + uid + "\r\nFN:Mirror Alice\r\nN:Alice;Mirror;;;\r\nEND:VCARD\r\n"
	groupID := id.MustNew(id.PrefixContactGroup)
	groupCard := contacts.EditGroupCard(contacts.NewGroupCard("mirror-grp-1", "Synced Team"), nil, []string{uid}, nil)
	projected, err := contacts.ParseGroupCard(groupCard)
	if err != nil {
		t.Fatalf("ParseGroupCard: %v", err)
	}

	var person sqlcgen.Contact
	var group sqlcgen.ContactGroup
	if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		person, err = h.svc.InsertContactTx(ctx, q, contacts.OriginProviderMirror(), p.WorkspaceID, roBook.ID, cardID, uid, "", rawCard)
		if err != nil {
			return err
		}
		group, err = h.svc.InsertContactGroupTx(ctx, q, contacts.OriginProviderMirror(), p.WorkspaceID, roBook.ID, groupID, "", groupCard, projected)
		if err != nil {
			return err
		}
		// Deleting a mirrored contact must NOT rewrite the mirrored group card.
		return h.svc.DeleteContactTx(ctx, q, contacts.OriginProviderMirror(), person)
	}); err != nil {
		t.Fatalf("ProviderMirror writes: %v", err)
	}
	if !strings.Contains(groupCard, "X-ADDRESSBOOKSERVER-MEMBER:urn:uuid:"+uid+"\r\n") {
		t.Fatalf("expected Apple group member with urn:uuid:%s, got:\n%s", uid, groupCard)
	}
	if calls := h.outbox.snapshot(); len(calls) != 0 {
		t.Fatalf("ProviderMirror produced outbox calls: %+v", calls)
	}
	reloadedGroup, err := h.svc.GetContactGroup(ctx, p.WorkspaceID, group.ID)
	if err != nil {
		t.Fatalf("GetContactGroup: %v", err)
	}
	if reloadedGroup.Version != group.Version {
		t.Fatalf("ProviderMirror contact delete unexpectedly rewrote group card (version %d -> %d)", group.Version, reloadedGroup.Version)
	}

	// ProviderMirror can rename, toggle read-only, detach, and delete a synced Address Book.
	if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if _, err := h.svc.RenameAddressBookTx(ctx, q, contacts.OriginProviderMirror(), p.WorkspaceID, roBook.ID, "Renamed Remote"); err != nil {
			return err
		}
		if err := h.svc.SetAddressBookReadOnlyTx(ctx, q, contacts.OriginProviderMirror(), p.WorkspaceID, roBook.ID, false); err != nil {
			return err
		}
		return h.svc.DetachSyncedAddressBookTx(ctx, q, contacts.OriginProviderMirror(), p.WorkspaceID, roBook.ID)
	}); err != nil {
		t.Fatalf("ProviderMirror lifecycle updates: %v", err)
	}
	// Now detached, user delete works.
	if err := h.svc.DeleteAddressBook(ctx, p, contacts.OriginUser(p.UserID), roBook.ID); err != nil {
		t.Fatalf("DeleteAddressBook after detach: %v", err)
	}
}

func TestContactsGroupsPhotosBulkMergeSearchAndExport(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	ctx := t.Context()
	p := h.principal

	bookA := h.createBook(t, p, "Personal")
	bookB := h.createBook(t, p, "Archive")
	googleBook := h.createSyncedBook(t, p, "google", "Google Contacts", false)

	photoURI := squarePNGDataURI(t)
	ada := h.createContact(t, p, bookA.ID, contacts.Edit{
		FirstName:    strPtr("Ada"),
		LastName:     strPtr("Lovelace"),
		Organization: strPtr("Analytical Engines"),
		Photo:        &photoURI,
		Details: []contacts.Detail{
			{Line: -1, Kind: "EMAIL", Label: "Work", Value: "ada@example.com"},
			{Line: -1, Kind: "EMAIL", Label: "Work", Value: "ada@EXAMPLE.COM"},
			{Line: -1, Kind: "TEL", Label: "Mobile", Value: "+1 (555) 234-5678"},
			{Line: -1, Kind: "NOTE", Value: "Pioneer of computing"},
		},
	})
	grace := h.createContact(t, p, bookA.ID, contacts.Edit{
		FirstName: strPtr("Grace"),
		LastName:  strPtr("Hopper"),
		Details: []contacts.Detail{
			{Line: -1, Kind: "EMAIL", Label: "Work", Value: "grace@navy.mil"},
		},
	})
	adaDup := h.createContact(t, p, bookA.ID, contacts.Edit{
		FirstName: strPtr("Ada"),
		LastName:  strPtr("Lovelace"),
		Details: []contacts.Detail{
			{Line: -1, Kind: "EMAIL", Label: "Home", Value: "ada.home@example.org"},
		},
	})

	// Photo retrieval works for embedded PNG and returns 404 for photoless contact.
	photoBytes, mediaType, err := h.svc.GetContactPhoto(ctx, p.WorkspaceID, ada.ID)
	if err != nil || mediaType != "image/png" || len(photoBytes) == 0 {
		t.Fatalf("GetContactPhoto(ada) = %d bytes, %q, %v", len(photoBytes), mediaType, err)
	}
	_, _, err = h.svc.GetContactPhoto(ctx, p.WorkspaceID, grace.ID)
	assertProblemCode(t, err, 404, "not_found")

	// Google Contacts refuses adding a photo.
	err = h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		_, err := h.svc.CreateContactTx(ctx, q, contacts.OriginUser(p.UserID), p.WorkspaceID, googleBook.ID, contacts.Edit{
			FirstName: strPtr("PhotoBlocked"),
			Photo:     &photoURI,
		})
		return err
	})
	assertProblemCode(t, err, 403, "contact_photo_read_only")

	// Create group, add AdaDup & Grace, rename group, and check FTS5 search by group name.
	grp := h.createGroup(t, p, bookA.ID, contacts.GroupCreate{Name: "Pioneers"})
	grp, err = h.svc.EditContactGroup(ctx, p, contacts.OriginUser(p.UserID), grp.ID, contacts.GroupETag(grp.ID, grp.Version), contacts.GroupEdit{
		Name:          strPtr("Founders"),
		AddContactIDs: []string{adaDup.ID, grace.ID},
	})
	if err != nil {
		t.Fatalf("EditContactGroup: %v", err)
	}
	res, err := h.svc.Search(ctx, p.WorkspaceID, contacts.SearchParams{Query: "Founders", GroupID: grp.ID, HasEmail: true, Limit: 20})
	if err != nil || res.TotalCount != 2 {
		t.Fatalf("Search(Founders) = %+v, err=%v; want 2 hits", res, err)
	}

	// Search by NANP phone digits and verify usableEmails deduplicates domain case.
	phoneRes, err := h.svc.Search(ctx, p.WorkspaceID, contacts.SearchParams{Query: "5552345678", Limit: 10})
	if err != nil || phoneRes.TotalCount != 1 || phoneRes.Items[0].ID != ada.ID {
		t.Fatalf("Search(phone) = %+v, err=%v", phoneRes, err)
	}
	if len(phoneRes.Items[0].Emails) != 1 || phoneRes.Items[0].Emails[0] != "ada@example.com" {
		t.Fatalf("Search usableEmails = %v, want [ada@example.com]", phoneRes.Items[0].Emails)
	}

	// Merge adaDup into ada -> combines email and transfers Founders membership to ada.
	merged, err := h.svc.MergeContacts(ctx, p, contacts.OriginUser(p.UserID), bookA.ID, contacts.MergeRequest{
		SurvivorID: ada.ID,
		Confirmed:  true,
		Contacts: []contacts.MergeSelection{
			{ID: ada.ID, IfMatch: contacts.ContactETag(ada.ID, ada.Version)},
			{ID: adaDup.ID, IfMatch: contacts.ContactETag(adaDup.ID, adaDup.Version)},
		},
	})
	if err != nil {
		t.Fatalf("MergeContacts: %v", err)
	}
	if !strings.Contains(merged.Card, "ada.home@example.org") {
		t.Fatalf("merged card missing duplicate email:\n%s", merged.Card)
	}
	if _, err := h.svc.GetContact(ctx, p.WorkspaceID, adaDup.ID); err == nil {
		t.Fatal("retired duplicate still exists after merge")
	}
	memberships, err := h.svc.ListContactMemberships(ctx, p.WorkspaceID, merged.ID, "", 20)
	if err != nil || len(memberships.Items) != 1 || memberships.Items[0].ID != grp.ID {
		t.Fatalf("merged survivor memberships = %+v, err=%v; want Founders", memberships, err)
	}

	// Bulk copy Grace to bookB, then bulk move Grace from bookA to bookB (which also removes Grace from Founders).
	count, err := h.svc.BulkAction(ctx, p, contacts.OriginUser(p.UserID), bookA.ID, contacts.BulkActionRequest{
		Action:            "copy",
		DestinationBookID: bookB.ID,
		Contacts:          []contacts.BulkSelection{{ID: grace.ID, IfMatch: contacts.ContactETag(grace.ID, grace.Version)}},
	})
	if err != nil || count != 1 {
		t.Fatalf("BulkAction(copy) = %d, %v", count, err)
	}
	count, err = h.svc.BulkAction(ctx, p, contacts.OriginUser(p.UserID), bookA.ID, contacts.BulkActionRequest{
		Action:            "move",
		DestinationBookID: bookB.ID,
		Contacts:          []contacts.BulkSelection{{ID: grace.ID, IfMatch: contacts.ContactETag(grace.ID, grace.Version)}},
	})
	if err != nil || count != 1 {
		t.Fatalf("BulkAction(move) = %d, %v", count, err)
	}
	movedGrace, err := h.svc.GetContact(ctx, p.WorkspaceID, grace.ID)
	if err != nil || movedGrace.AddressBookID != bookB.ID {
		t.Fatalf("moved Grace = %+v, err=%v; want bookB", movedGrace, err)
	}
	graceMemberships, err := h.svc.ListContactMemberships(ctx, p.WorkspaceID, grace.ID, "", 20)
	if err != nil || len(graceMemberships.Items) != 0 {
		t.Fatalf("moved Grace still in source group: %+v", graceMemberships)
	}

	// Streaming export of Address Book, Contact Group, Contact, and Selection.
	var exported []string
	if err := h.svc.ExportAddressBook(ctx, p.WorkspaceID, bookA.ID, func(card string) error {
		exported = append(exported, card)
		return nil
	}); err != nil {
		t.Fatalf("ExportAddressBook: %v", err)
	}
	if len(exported) != 2 { // merged Ada + Founders group
		t.Fatalf("ExportAddressBook yielded %d cards, want 2", len(exported))
	}
	var selExported []string
	err = h.svc.ExportContactSelection(ctx, p.WorkspaceID, []string{merged.ID, id.MustNew(id.PrefixContact)}, func(card string) error {
		selExported = append(selExported, card)
		return nil
	})
	assertProblemCode(t, err, 404, "not_found")
	if len(selExported) != 0 {
		t.Fatalf("ExportContactSelection streamed %d cards before failing missing ID", len(selExported))
	}

	// Cross-workspace isolation on search & read.
	bob := h.seedWorkspace(t, "bob")
	bobSearch, err := h.svc.Search(ctx, bob.WorkspaceID, contacts.SearchParams{Query: "Lovelace", Limit: 10})
	if err != nil || bobSearch.TotalCount != 0 {
		t.Fatalf("cross-workspace search leaked results: %+v, err=%v", bobSearch, err)
	}
	_, err = h.svc.GetContact(ctx, bob.WorkspaceID, merged.ID)
	assertProblemCode(t, err, 404, "not_found")
}

func TestImportPreviewStartAndJobExecution(t *testing.T) {
	t.Parallel()
	h := newHarness(t)
	ctx := t.Context()
	p := h.principal

	vcardFile := strings.Join([]string{
		"BEGIN:VCARD\r\nVERSION:4.0\r\nUID:imp-person-1\r\nFN:Katherine Johnson\r\nN:Johnson;Katherine;;;\r\nEMAIL:katherine@nasa.gov\r\nEND:VCARD\r\n",
		"BEGIN:VCARD\r\nVERSION:3.0\r\nUID:imp-group-1\r\nFN:NASA\r\nN:NASA;;;;\r\nX-ADDRESSBOOKSERVER-KIND:group\r\nX-ADDRESSBOOKSERVER-MEMBER:imp-person-1\r\nEND:VCARD\r\n",
		"BEGIN:VCARD\r\nVERSION:2.1\r\nFN:Broken\r\nEND:VCARD\r\n",
	}, "")

	preview, err := h.svc.PreviewImport(ctx, p.WorkspaceID, contacts.ImportSource{
		NewAddressBookName: "Imported NASA",
		VCard:              vcardFile,
	})
	if err != nil {
		t.Fatalf("PreviewImport: %v", err)
	}
	if preview.Contacts != 1 || preview.Groups != 1 || preview.Malformed != 1 {
		t.Fatalf("PreviewImport counts = %+v, want 1 contact, 1 group, 1 malformed", preview)
	}

	var accepted contacts.ImportAccepted
	if err := h.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		var err error
		accepted, err = h.svc.StartImportTx(ctx, q, contacts.OriginUser(p.UserID), p.WorkspaceID, contacts.StartImportRequest{
			ImportSource: contacts.ImportSource{
				NewAddressBookName: "Imported NASA",
				VCard:              vcardFile,
			},
			DuplicatePolicy: "skip",
		})
		return err
	}); err != nil {
		t.Fatalf("StartImportTx: %v", err)
	}
	if accepted.JobID == "" || accepted.AddressBookID == "" {
		t.Fatalf("StartImportTx returned empty IDs: %+v", accepted)
	}

	// Execute the registered contacts.import handler synchronously (no sleeps).
	handler := h.jobs.handlers[contacts.ImportJobKind]
	if handler == nil {
		t.Fatalf("job kind %q not registered", contacts.ImportJobKind)
	}
	h.outbox.reset()
	h.resetChanges()
	run := &fakeJobRun{
		workspaceID: p.WorkspaceID,
		payload:     h.jobs.enqueued[0].payload,
	}
	if err := handler(ctx, run); err != nil {
		t.Fatalf("import job handler error: %v", err)
	}
	if !run.completedRun {
		t.Fatal("import job did not call CompleteTx")
	}
	var done struct {
		Phase     string `json:"phase"`
		Created   int    `json:"created"`
		Malformed int    `json:"malformed"`
	}
	if err := json.Unmarshal(run.completed, &done); err != nil {
		t.Fatalf("unmarshal completion progress: %v", err)
	}
	if done.Phase != "complete" || done.Created != 2 || done.Malformed != 1 {
		t.Fatalf("completion progress = %+v, want complete/2/1", done)
	}

	// Outbox saw both Contact and Group upserts under OriginImport(), and FTS5 finds the contact by group name!
	if calls := h.outbox.snapshot(); len(calls) != 2 {
		t.Fatalf("import outbox calls = %+v, want 2", calls)
	}
	found, err := h.svc.Search(ctx, p.WorkspaceID, contacts.SearchParams{Query: "NASA", AddressBookID: accepted.AddressBookID, Limit: 10})
	if err != nil || found.TotalCount != 1 {
		t.Fatalf("Search after import = %+v, err=%v; want 1 hit", found, err)
	}

	// Lease-lost error propagates unwrapped so the job runner retries it; corrupt payload returns PermanentJobError.
	leaseRun := &fakeJobRun{
		workspaceID: p.WorkspaceID,
		payload:     h.jobs.enqueued[0].payload,
		progressErr: contacts.ErrJobLeaseLost,
	}
	if err := handler(ctx, leaseRun); !errors.Is(err, contacts.ErrJobLeaseLost) {
		t.Fatalf("lease-lost error = %v, want ErrJobLeaseLost", err)
	}
	badRun := &fakeJobRun{workspaceID: p.WorkspaceID, payload: []byte("{bad")}
	var perm contacts.PermanentJobError
	if err := handler(ctx, badRun); !errors.As(err, &perm) {
		t.Fatalf("corrupt payload error = %v, want PermanentJobError", err)
	}
}
