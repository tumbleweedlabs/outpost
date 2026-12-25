package contacts

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"sync"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/httpx"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
)

// Options configures the stateful Contacts Service. All collaborators and
// callbacks (except Clock and Logger, which default to RealClock and
// slog.Default) are required so callers cannot pass partial dependency structs
// with nil function fields.
type Options struct {
	Store             *db.Store
	Jobs              JobQueue
	Clock             clock.Clock
	Logger            *slog.Logger
	AuthorizeMutation httpx.AuthorizeMutationFunc
	ProviderOutbox    ProviderOutbox
	OnWorkspaceChange func(wsync.Change)
}

// Service owns stateful Address Book, Contact, Contact Group, merge, bulk
// action, FTS5 search, vCard import/export, workspace change recording, and
// Contact import job registration.
type Service struct {
	store              *db.Store
	jobs               JobQueue
	clock              clock.Clock
	logger             *slog.Logger
	authorize          httpx.AuthorizeMutationFunc
	outbox             ProviderOutbox
	onWorkspaceChange  func(wsync.Change)
	hookMu             sync.RWMutex
	contactFollowHooks []ContactFollowHook
}

// NewService constructs a Contacts Service with explicit typed dependencies.
func NewService(opts Options) (*Service, error) {
	if opts.Store == nil {
		return nil, errors.New("contacts: db store is required")
	}
	if opts.Jobs == nil {
		return nil, errors.New("contacts: job queue is required")
	}
	if opts.AuthorizeMutation == nil {
		return nil, errors.New("contacts: authorize mutation callback is required")
	}
	if opts.ProviderOutbox == nil {
		return nil, errors.New("contacts: provider outbox is required")
	}
	if opts.OnWorkspaceChange == nil {
		return nil, errors.New("contacts: onWorkspaceChange callback is required")
	}
	clk := opts.Clock
	if clk == nil {
		clk = clock.RealClock{}
	}
	logger := opts.Logger
	if logger == nil {
		logger = slog.Default()
	}
	return &Service{
		store:             opts.Store,
		jobs:              opts.Jobs,
		clock:             clk,
		logger:            logger,
		authorize:         opts.AuthorizeMutation,
		outbox:            opts.ProviderOutbox,
		onWorkspaceChange: opts.OnWorkspaceChange,
	}, nil
}

// Store returns the Service's underlying database Store.
func (s *Service) Store() *db.Store {
	return s.store
}

// Clock returns the Service's Clock.
func (s *Service) Clock() clock.Clock {
	return s.clock
}

// SetContactFollowHook replaces any registered hooks with hook (or clears all
// hooks when hook is nil). Registered hooks are notified transactionally on
// every canonical Contact insert, replace, merge, delete, or Address Book
// detach (and consulted for following-task counts on Contact reads).
func (s *Service) SetContactFollowHook(hook ContactFollowHook) {
	s.hookMu.Lock()
	if hook == nil {
		s.contactFollowHooks = nil
	} else {
		s.contactFollowHooks = []ContactFollowHook{hook}
	}
	s.hookMu.Unlock()
}

// AddContactFollowHook appends a transactional hook alongside any already
// registered ContactFollowHook listeners.
func (s *Service) AddContactFollowHook(hook ContactFollowHook) {
	if hook == nil {
		return
	}
	s.hookMu.Lock()
	s.contactFollowHooks = append(s.contactFollowHooks, hook)
	s.hookMu.Unlock()
}

func (s *Service) getContactFollowHook() ContactFollowHook {
	s.hookMu.RLock()
	defer s.hookMu.RUnlock()
	switch len(s.contactFollowHooks) {
	case 0:
		return nil
	case 1:
		return s.contactFollowHooks[0]
	default:
		cp := make([]ContactFollowHook, len(s.contactFollowHooks))
		copy(cp, s.contactFollowHooks)
		return fanoutContactFollowHook(cp)
	}
}

type fanoutContactFollowHook []ContactFollowHook

func (hooks fanoutContactFollowHook) OnContactUpsertTx(ctx context.Context, q *sqlcgen.Queries, origin Origin, row sqlcgen.Contact) error {
	for _, h := range hooks {
		if err := h.OnContactUpsertTx(ctx, q, origin, row); err != nil {
			return err
		}
	}
	return nil
}

func (hooks fanoutContactFollowHook) OnContactsMergedTx(ctx context.Context, q *sqlcgen.Queries, origin Origin, survivor sqlcgen.Contact, duplicates []sqlcgen.Contact) error {
	for _, h := range hooks {
		if err := h.OnContactsMergedTx(ctx, q, origin, survivor, duplicates); err != nil {
			return err
		}
	}
	return nil
}

func (hooks fanoutContactFollowHook) OnContactDeleteTx(ctx context.Context, q *sqlcgen.Queries, origin Origin, row sqlcgen.Contact, action ContactFollowAction) error {
	for _, h := range hooks {
		if err := h.OnContactDeleteTx(ctx, q, origin, row, action); err != nil {
			return err
		}
	}
	return nil
}

func (hooks fanoutContactFollowHook) CountBirthdayFollowingTasksTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, contactID string) (int64, error) {
	var total int64
	for _, h := range hooks {
		n, err := h.CountBirthdayFollowingTasksTx(ctx, q, workspaceID, contactID)
		if err != nil {
			return 0, err
		}
		total += n
	}
	return total, nil
}

// writeTx authorizes p inside a SQLite write transaction and executes work.
func (s *Service) writeTx(ctx context.Context, p *authctx.Principal, work func(context.Context, *sqlcgen.Queries, string) error) error {
	if p == nil {
		return authctx.ErrUnauthenticated
	}
	return s.store.WriteTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
		if err := s.authorize(ctx, q, p, false, false); err != nil {
			return err
		}
		return work(ctx, q, p.WorkspaceID)
	})
}

// RecordChangeTx appends a Contacts-pillar change to workspace_changes inside
// the caller's write transaction and schedules post-commit notification.
func (s *Service) RecordChangeTx(ctx context.Context, q *sqlcgen.Queries, in wsync.AppendInput) error {
	in.Pillar = "contacts"
	change, err := wsync.AppendChangeTx(ctx, q, s.clock, in)
	if err != nil {
		return err
	}
	cb := s.onWorkspaceChange
	db.AfterCommit(ctx, func() {
		cb(change)
	})
	return nil
}

// RecordAddressBookChangeTx appends an Address Book change inside the caller's
// write transaction.
func (s *Service) RecordAddressBookChangeTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, bookID string, op wsync.Op) error {
	return s.RecordChangeTx(ctx, q, wsync.AppendInput{
		WorkspaceID:  workspaceID,
		ResourceType: "address_book",
		ResourceID:   bookID,
		Op:           op,
	})
}

// RecordContactChangeTx updates FTS5 (on upsert) and appends a Contact change
// inside the caller's write transaction.
func (s *Service) RecordContactChangeTx(ctx context.Context, q *sqlcgen.Queries, row sqlcgen.Contact, op wsync.Op) error {
	in := wsync.AppendInput{
		WorkspaceID:  row.WorkspaceID,
		ResourceType: "contact",
		ResourceID:   row.ID,
		ParentID:     row.AddressBookID,
		Op:           op,
	}
	if op == wsync.OpUpsert {
		if err := db.IndexContacts(ctx, q, row.WorkspaceID, row.ID); err != nil {
			return err
		}
		in.ETag = ContactETag(row.ID, row.Version)
	}
	return s.RecordChangeTx(ctx, q, in)
}

// RecordGroupChangeTx refreshes affected Contact FTS5 group names and appends
// a Contact Group change inside the caller's write transaction.
func (s *Service) RecordGroupChangeTx(ctx context.Context, q *sqlcgen.Queries, row sqlcgen.ContactGroup, op wsync.Op, affectedUIDs []string) error {
	if err := db.RefreshContactSearchGroups(ctx, q, row.WorkspaceID, row.AddressBookID, affectedUIDs); err != nil {
		return err
	}
	in := wsync.AppendInput{
		WorkspaceID:  row.WorkspaceID,
		ResourceType: "contact_group",
		ResourceID:   row.ID,
		ParentID:     row.AddressBookID,
		Op:           op,
	}
	if op == wsync.OpUpsert {
		in.ETag = GroupETag(row.ID, row.Version)
	}
	return s.RecordChangeTx(ctx, q, in)
}

// ContactETag formats the strong ETag for a Contact row.
func ContactETag(contactID string, version int64) string {
	return fmt.Sprintf(`"%s-%d"`, contactID, version)
}

// GroupETag formats the strong ETag for a Contact Group row.
func GroupETag(groupID string, version int64) string {
	return fmt.Sprintf(`"%s-%d"`, groupID, version)
}

// PhotoURL returns the same-origin embedded photo URL for a Contact version,
// or empty when version is 0 (no supported embedded photo).
func PhotoURL(contactID string, version int64) string {
	if version == 0 {
		return ""
	}
	return fmt.Sprintf("/api/v1/contacts/%s/photo?v=%d", contactID, version)
}

// DAVCardName returns the CardDAV member filename for a Contact or Group.
func DAVCardName(objectID string, name sql.NullString) string {
	if name.Valid {
		return name.String
	}
	return objectID + ".vcf"
}

// CheckContactMatch enforces If-Match precondition matching on a Contact.
func CheckContactMatch(row sqlcgen.Contact, match string) error {
	if match == "" {
		return httpx.NewProblem(428, "precondition_required", "Supply the Contact ETag")
	}
	if etag := ContactETag(row.ID, row.Version); match != etag {
		return httpx.NewProblem(412, "precondition_failed", "The Contact has changed").WithExtension("current_etag", etag)
	}
	return nil
}

// CheckGroupMatch enforces If-Match precondition matching on a Contact Group.
func CheckGroupMatch(row sqlcgen.ContactGroup, match string) error {
	etag := GroupETag(row.ID, row.Version)
	switch {
	case match == "":
		return httpx.NewProblem(428, "precondition_required", "Supply the Contact Group ETag in If-Match")
	case match != etag:
		return httpx.NewProblem(412, "precondition_failed", "The Contact Group has changed").WithExtension("current_etag", etag)
	}
	return nil
}

// ReadCursor decodes and validates a Contacts pagination cursor.
func ReadCursor(raw, scope string, prefix id.Prefix) (pagination.Cursor, error) {
	if raw == "" {
		return pagination.Cursor{}, nil
	}
	cursor, err := pagination.DecodeCursor(raw)
	if err != nil || !id.IsValid(prefix, cursor.ID) || !strings.HasPrefix(cursor.Timestamp, scope) {
		return pagination.Cursor{}, httpx.NewProblem(400, "invalid_cursor", "Invalid pagination cursor")
	}
	return cursor, nil
}

// BuildPage slices a limit+1 result list into a cursor-paginated Page.
func BuildPage[T any](items []T, limit int, next func(T) (pagination.Cursor, error)) (pagination.Page[T], error) {
	result := pagination.Page[T]{Items: items, HasMore: len(items) > limit}
	if result.HasMore {
		result.Items = items[:limit]
		cursor, err := next(result.Items[limit-1])
		if err != nil {
			return result, err
		}
		token, err := pagination.EncodeCursor(cursor)
		if err != nil {
			return result, err
		}
		result.NextCursor = &token
	}
	return result, nil
}

// EnsureAvailableAddressObjectUIDTx checks the shared Contact and Contact
// Group UID namespace inside the write transaction.
func EnsureAvailableAddressObjectUIDTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, bookID, uid string) error {
	used, err := q.AddressObjectUIDInUse(ctx, sqlcgen.AddressObjectUIDInUseParams{
		WorkspaceID:   workspaceID,
		AddressBookID: bookID,
		Uid:           uid,
	})
	if err != nil {
		return err
	}
	if used.Bool {
		return httpx.NewProblem(409, "duplicate_contact_uid", "An address object with this UID already exists in this Address Book")
	}
	return nil
}

// AddressObjectByUIDTx looks up either the Contact or Contact Group holding
// uid in bookID.
func AddressObjectByUIDTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, bookID, uid string) (sqlcgen.Contact, sqlcgen.ContactGroup, error) {
	person, err := q.ContactByBookUID(ctx, sqlcgen.ContactByBookUIDParams{
		WorkspaceID:   workspaceID,
		AddressBookID: bookID,
		Uid:           uid,
	})
	if !errors.Is(err, sql.ErrNoRows) {
		return person, sqlcgen.ContactGroup{}, err
	}
	group, err := q.ContactGroupByBookUID(ctx, sqlcgen.ContactGroupByBookUIDParams{
		WorkspaceID:   workspaceID,
		AddressBookID: bookID,
		Uid:           uid,
	})
	if errors.Is(err, sql.ErrNoRows) {
		err = nil
	}
	return person, group, err
}

// MemberDifference returns the UIDs in from that do not appear in excluding.
func MemberDifference(from, excluding []string) []string {
	other := make(map[string]bool, len(excluding))
	for _, uid := range excluding {
		other[uid] = true
	}
	var remaining []string
	for _, uid := range from {
		if !other[uid] {
			remaining = append(remaining, uid)
		}
	}
	return remaining
}

// ErrReadOnlyAddressBook returns the RFC 9457 Problem for attempting to mutate
// a read-only Address Book.
func ErrReadOnlyAddressBook() error {
	return httpx.NewProblem(403, "read_only_address_book", "This Address Book is read-only: the provider does not allow changes, or changes are turned off in Settings. Copy Contacts to another Address Book to change them.")
}

// nativeCardVersionTx returns the vCard version a synced Address Book already
// uses: that of its existing cards, or 3.0, which every CardDAV server accepts
// and some (such as iCloud) require. It returns "" for a non-synced book.
func nativeCardVersionTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, bookID string, group bool) (string, error) {
	_, err := q.GetDAVCollectionForAddressBook(ctx, sqlcgen.GetDAVCollectionForAddressBookParams{
		WorkspaceID:   workspaceID,
		AddressBookID: sql.NullString{String: bookID, Valid: true},
	})
	if errors.Is(err, sql.ErrNoRows) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	params := sqlcgen.SampleAddressBookCardHeadParams{WorkspaceID: workspaceID, AddressBookID: bookID}
	samples := []func() (string, error){
		func() (string, error) { return q.SampleAddressBookCardHead(ctx, params) },
		func() (string, error) {
			return q.SampleAddressBookGroupHead(ctx, sqlcgen.SampleAddressBookGroupHeadParams(params))
		},
	}
	if group {
		samples[0], samples[1] = samples[1], samples[0]
	}
	for _, sample := range samples {
		head, err := sample()
		if errors.Is(err, sql.ErrNoRows) {
			continue
		}
		if err != nil {
			return "", err
		}
		if version := CardVersion(head); version == "3.0" || version == "4.0" {
			return version, nil
		}
	}
	return "3.0", nil
}

// NativeContactCardTx rewrites a person card arriving in a synced Address Book
// into that book's vCard version.
func NativeContactCardTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, bookID, card string) (string, error) {
	version, err := nativeCardVersionTx(ctx, q, workspaceID, bookID, false)
	if err != nil || version == "" || CardVersion(card) == version {
		return card, err
	}
	converted, err := ConvertCard(card, version)
	if err != nil {
		return card, nil // Not a card Outpost can rewrite; send it as it is.
	}
	return converted, nil
}

// NativeGroupStyleTx returns the group format a new Contact Group in bookID
// uses: vCard 4.0 KIND:group when the book holds 4.0 cards, else Apple's 3.0
// X-ADDRESSBOOKSERVER-KIND (also used for local books).
func NativeGroupStyleTx(ctx context.Context, q *sqlcgen.Queries, workspaceID, bookID string) (GroupStyle, error) {
	version, err := nativeCardVersionTx(ctx, q, workspaceID, bookID, true)
	if version == "4.0" {
		return GroupStyleKind, err
	}
	return GroupStyleApple, err
}
