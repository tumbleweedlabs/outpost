package mail_test

import (
	"context"
	"database/sql"
	"errors"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/tumbleweedlabs/outpost/internal/clock"
	"github.com/tumbleweedlabs/outpost/internal/crypto"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/mail"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
)

func strPtr(s string) *string { return &s }

func TestSignatureCRUDAndETag(t *testing.T) {
	t.Parallel()
	svc, _, _, userID, workspaceID := newTestMailService(t, nil, false)

	// Empty workspace starts with an empty non-nil list.
	list, err := svc.ListSignatures(t.Context(), workspaceID)
	if err != nil {
		t.Fatalf("ListSignatures: %v", err)
	}
	if list == nil || len(list) != 0 {
		t.Fatalf("initial list = %#v, want empty non-nil slice", list)
	}

	first, err := svc.CreateSignature(t.Context(), workspaceID, userID, mail.SignatureParams{
		Name:     "Work",
		BodyHTML: "<p>Best,<br><strong>Alice</strong></p>",
	})
	if err != nil {
		t.Fatalf("CreateSignature(first): %v", err)
	}
	if !id.IsValid(id.PrefixMailSignature, first.ID) {
		t.Fatalf("first.ID = %q, want valid sig_ UUIDv7", first.ID)
	}
	if first.Name != "Work" || first.BodyText != "Best,\nAlice" || first.ETag != `"`+first.ID+`-1"` {
		t.Fatalf("first = %+v", first)
	}

	second, err := svc.CreateSignature(t.Context(), workspaceID, userID, mail.SignatureParams{
		Name:     "Personal",
		BodyHTML: "<p>Cheers, Alice</p>",
	})
	if err != nil {
		t.Fatalf("CreateSignature(second): %v", err)
	}

	list, err = svc.ListSignatures(t.Context(), workspaceID)
	if err != nil {
		t.Fatalf("ListSignatures: %v", err)
	}
	if len(list) != 2 || list[0].ID != first.ID || list[1].ID != second.ID {
		t.Fatalf("list = %+v, want [%s, %s]", list, first.ID, second.ID)
	}

	// PATCH requires If-Match.
	if _, err := svc.UpdateSignature(t.Context(), workspaceID, userID, first.ID, "", mail.SignaturePatch{Name: strPtr("Work Updated")}); !errors.Is(err, mail.ErrIfMatchRequired) {
		t.Fatalf("UpdateSignature without If-Match: got %v, want ErrIfMatchRequired", err)
	}

	// Stale If-Match returns VersionConflictError with current ETag.
	_, err = svc.UpdateSignature(t.Context(), workspaceID, userID, first.ID, `"`+first.ID+`-99"`, mail.SignaturePatch{Name: strPtr("Work Updated")})
	var conflict *mail.VersionConflictError
	if !errors.As(err, &conflict) || conflict.CurrentETag != first.ETag {
		t.Fatalf("UpdateSignature stale If-Match: got %v, want VersionConflictError(%s)", err, first.ETag)
	}

	// Updating name only preserves body.
	updated, err := svc.UpdateSignature(t.Context(), workspaceID, userID, first.ID, first.ETag, mail.SignaturePatch{
		Name: strPtr("Work Formal"),
	})
	if err != nil {
		t.Fatalf("UpdateSignature(name): %v", err)
	}
	if updated.Name != "Work Formal" || updated.BodyHTML != first.BodyHTML || updated.BodyText != first.BodyText || updated.ETag != `"`+first.ID+`-2"` {
		t.Fatalf("updated = %+v", updated)
	}

	// Updating body only preserves name and clears body when empty.
	cleared, err := svc.UpdateSignature(t.Context(), workspaceID, userID, first.ID, updated.ETag, mail.SignaturePatch{
		BodyHTML: strPtr(""),
	})
	if err != nil {
		t.Fatalf("UpdateSignature(clear body): %v", err)
	}
	if cleared.Name != "Work Formal" || cleared.BodyHTML != "" || cleared.BodyText != "" || cleared.ETag != `"`+first.ID+`-3"` {
		t.Fatalf("cleared = %+v", cleared)
	}

	// Unknown / invalid IDs return ErrSignatureNotFound.
	if _, err := svc.UpdateSignature(t.Context(), workspaceID, userID, "not-a-sig", cleared.ETag, mail.SignaturePatch{Name: strPtr("X")}); !errors.Is(err, mail.ErrSignatureNotFound) {
		t.Fatalf("UpdateSignature(invalid id): got %v, want ErrSignatureNotFound", err)
	}
	if _, err := svc.UpdateSignature(t.Context(), workspaceID, userID, id.MustNew(id.PrefixMailSignature), cleared.ETag, mail.SignaturePatch{Name: strPtr("X")}); !errors.Is(err, mail.ErrSignatureNotFound) {
		t.Fatalf("UpdateSignature(unknown id): got %v, want ErrSignatureNotFound", err)
	}

	// Delete rejects stale If-Match, then succeeds with matching ETag.
	err = svc.DeleteSignature(t.Context(), workspaceID, userID, first.ID, first.ETag)
	conflict = nil
	if !errors.As(err, &conflict) || conflict.CurrentETag != cleared.ETag {
		t.Fatalf("DeleteSignature(stale If-Match): got %v, want VersionConflictError(%s)", err, cleared.ETag)
	}
	if err := svc.DeleteSignature(t.Context(), workspaceID, userID, first.ID, cleared.ETag); err != nil {
		t.Fatalf("DeleteSignature(matching If-Match): %v", err)
	}
	// Deleting without If-Match also succeeds.
	if err := svc.DeleteSignature(t.Context(), workspaceID, userID, second.ID, ""); err != nil {
		t.Fatalf("DeleteSignature(no If-Match): %v", err)
	}
	if err := svc.DeleteSignature(t.Context(), workspaceID, userID, second.ID, ""); !errors.Is(err, mail.ErrSignatureNotFound) {
		t.Fatalf("DeleteSignature(already deleted): got %v, want ErrSignatureNotFound", err)
	}
}

func TestSignatureSanitizationAndLimits(t *testing.T) {
	t.Parallel()
	svc, _, _, userID, workspaceID := newTestMailService(t, nil, false)

	// Unsafe HTML is stripped, safe links and text survive, control chars in name are normalized.
	sig, err := svc.CreateSignature(t.Context(), workspaceID, userID, mail.SignatureParams{
		Name: "  Team\r\nSupport  ",
		BodyHTML: `<p>Thanks,<br><b>Alice</b></p><script>alert(1)</script>` +
			`<img src="https://tracker.example/p.gif" onerror="alert(2)">` +
			`<a href="javascript:alert(3)">click</a>` +
			`<p><a href="https://example.test">Website</a></p>`,
	})
	if err != nil {
		t.Fatalf("CreateSignature: %v", err)
	}
	if sig.Name != "Team  Support" {
		t.Fatalf("sig.Name = %q, want %q", sig.Name, "Team  Support")
	}
	for _, bad := range []string{"<script", "alert", "<img", "tracker", "javascript:", "onerror"} {
		if strings.Contains(sig.BodyHTML, bad) {
			t.Fatalf("sanitized BodyHTML retained %q: %s", bad, sig.BodyHTML)
		}
	}
	if !strings.Contains(sig.BodyHTML, `href="https://example.test"`) || !strings.Contains(sig.BodyText, "Website") {
		t.Fatalf("sanitized signature lost safe link: html=%q text=%q", sig.BodyHTML, sig.BodyText)
	}

	// Markup with no text collapses to empty body_html and body_text.
	emptyBody, err := svc.CreateSignature(t.Context(), workspaceID, userID, mail.SignatureParams{
		Name:     "Blank",
		BodyHTML: "<p><br></p>",
	})
	if err != nil {
		t.Fatalf("CreateSignature(blank body): %v", err)
	}
	if emptyBody.BodyHTML != "" || emptyBody.BodyText != "" {
		t.Fatalf("blank markup kept body: %+v", emptyBody)
	}

	// Exactly 100 multibyte runes is accepted; 101 runes is rejected.
	exact100 := strings.Repeat("é", 100)
	if _, err := svc.CreateSignature(t.Context(), workspaceID, userID, mail.SignatureParams{Name: exact100}); err != nil {
		t.Fatalf("100-rune name rejected: %v", err)
	}
	if _, err := svc.CreateSignature(t.Context(), workspaceID, userID, mail.SignatureParams{Name: strings.Repeat("é", 101)}); !errors.Is(err, mail.ErrInvalidSignature) {
		t.Fatalf("101-rune name: got %v, want ErrInvalidSignature", err)
	}

	// Empty, whitespace-only, control-only, and invalid UTF-8 inputs are rejected.
	for _, bad := range []mail.SignatureParams{
		{Name: ""},
		{Name: "   \t\r\n  "},
		{Name: string([]byte{0xff, 0xfe})},
		{Name: "Valid", BodyHTML: string([]byte{0xff, 0xfe})},
		{Name: "TooBig", BodyHTML: "<p>" + strings.Repeat("a", 64<<10) + "</p>"},
	} {
		if _, err := svc.CreateSignature(t.Context(), workspaceID, userID, bad); !errors.Is(err, mail.ErrInvalidSignature) {
			t.Fatalf("CreateSignature(%q, len=%d): got %v, want ErrInvalidSignature", bad.Name, len(bad.BodyHTML), err)
		}
	}

	// Updating name to empty is also rejected.
	if _, err := svc.UpdateSignature(t.Context(), workspaceID, userID, sig.ID, sig.ETag, mail.SignaturePatch{Name: strPtr("   ")}); !errors.Is(err, mail.ErrInvalidSignature) {
		t.Fatalf("UpdateSignature(blank name): got %v, want ErrInvalidSignature", err)
	}
}

func TestSignatureDeleteClearsIdentityRefs(t *testing.T) {
	t.Parallel()
	svc, store, _, userID, workspaceID := newTestMailService(t, nil, false)

	sigA, err := svc.CreateSignature(t.Context(), workspaceID, userID, mail.SignatureParams{
		Name:     "Primary Sig",
		BodyHTML: "<p>Primary</p>",
	})
	if err != nil {
		t.Fatalf("CreateSignature(A): %v", err)
	}
	sigB, err := svc.CreateSignature(t.Context(), workspaceID, userID, mail.SignatureParams{
		Name:     "Reply Sig",
		BodyHTML: "<p>Reply</p>",
	})
	if err != nil {
		t.Fatalf("CreateSignature(B): %v", err)
	}

	// Seed a Mail Account (trigger creates primary identity) and two alias identities.
	acctID := id.MustNew(id.PrefixMailAccount)
	primaryID := "sid_" + strings.TrimPrefix(acctID, "mac_")
	aliasMixedID := id.MustNew(id.PrefixSendingIdentity)
	aliasOtherID := id.MustNew(id.PrefixSendingIdentity)
	now := db.FormatTime(time.Date(2026, 11, 30, 12, 0, 0, 0, time.UTC))

	if err := store.WriteTx(t.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
		if _, err := q.CreateMailAccount(ctx, sqlcgen.CreateMailAccountParams{
			ID: acctID, WorkspaceID: workspaceID, Name: "Personal", Email: "alice@example.test",
			Color: "#3b82f6", Provider: "generic", Protocol: "imap", AuthKind: "password",
			ImapHost: "imap.example.test", ImapPort: 993, ImapSecurity: "tls", ImapUsername: "alice@example.test",
			CredentialCipher: "cipher", State: "ready",
			CreatedAt: now, UpdatedAt: now,
		}); err != nil {
			return err
		}
		if _, err := q.CreateMailIdentity(ctx, sqlcgen.CreateMailIdentityParams{
			ID: aliasMixedID, WorkspaceID: workspaceID, MailAccountID: acctID,
			Email: "mixed@example.test", DisplayName: "Mixed", SignatureOnReplies: true,
			CreatedAt: now, UpdatedAt: now,
		}); err != nil {
			return err
		}
		if _, err := q.CreateMailIdentity(ctx, sqlcgen.CreateMailIdentityParams{
			ID: aliasOtherID, WorkspaceID: workspaceID, MailAccountID: acctID,
			Email: "other@example.test", DisplayName: "Other", SignatureOnReplies: true,
			CreatedAt: now, UpdatedAt: now,
		}); err != nil {
			return err
		}
		return nil
	}); err != nil {
		t.Fatalf("seed account/identities: %v", err)
	}

	// Point primary at sigA for both, aliasMixed at sigA/sigB, aliasOther at sigB/sigB.
	for _, stmt := range []struct {
		id, newSig, replySig string
	}{
		{primaryID, sigA.ID, sigA.ID},
		{aliasMixedID, sigA.ID, sigB.ID},
		{aliasOtherID, sigB.ID, sigB.ID},
	} {
		if _, err := store.Writer().ExecContext(t.Context(),
			`UPDATE mail_identities SET new_signature_id = ?, reply_signature_id = ? WHERE id = ?`,
			stmt.newSig, stmt.replySig, stmt.id); err != nil {
			t.Fatalf("wire identity %s: %v", stmt.id, err)
		}
	}

	// Delete sigA: references to sigA clear while references to sigB stay intact.
	if err := svc.DeleteSignature(t.Context(), workspaceID, userID, sigA.ID, sigA.ETag); err != nil {
		t.Fatalf("DeleteSignature(A): %v", err)
	}

	checkIdentity := func(identID, wantNew, wantReply string, wantVersion int64) {
		t.Helper()
		row, err := store.Queries().GetMailIdentity(t.Context(), sqlcgen.GetMailIdentityParams{
			WorkspaceID: workspaceID,
			ID:          identID,
		})
		if err != nil {
			t.Fatalf("GetMailIdentity(%s): %v", identID, err)
		}
		if row.NewSignatureID != wantNew || row.ReplySignatureID != wantReply || row.Version != wantVersion {
			t.Fatalf("identity %s = (new=%q, reply=%q, v=%d), want (%q, %q, v=%d)",
				identID, row.NewSignatureID, row.ReplySignatureID, row.Version, wantNew, wantReply, wantVersion)
		}
	}
	checkIdentity(primaryID, "", "", 2)
	checkIdentity(aliasMixedID, "", sigB.ID, 2)
	checkIdentity(aliasOtherID, sigB.ID, sigB.ID, 1)
}

func TestSignatureMigrationBackfill(t *testing.T) {
	t.Parallel()
	dir := t.TempDir()
	previous := testutil.MigrationsBefore(t, "mail_signatures")

	older, err := db.Open(t.Context(), db.OpenOptions{DataDir: dir, MigrationsFS: previous})
	if err != nil {
		t.Fatalf("open pre-migration db: %v", err)
	}
	if err := older.Migrate(t.Context()); err != nil {
		t.Fatalf("migrate pre-migration db: %v", err)
	}

	now := db.FormatTime(time.Date(2026, 11, 15, 10, 0, 0, 0, time.UTC))
	later := db.FormatTime(time.Date(2026, 11, 15, 10, 5, 0, 0, time.UTC))

	ws1User := id.MustNew(id.PrefixUser)
	ws1 := "wks_" + strings.TrimPrefix(ws1User, "usr_")
	ws2User := id.MustNew(id.PrefixUser)
	ws2 := "wks_" + strings.TrimPrefix(ws2User, "usr_")

	acct1 := id.MustNew(id.PrefixMailAccount)
	acct1Primary := "sid_" + strings.TrimPrefix(acct1, "mac_")
	acct2 := id.MustNew(id.PrefixMailAccount)
	acct2Primary := "sid_" + strings.TrimPrefix(acct2, "mac_")
	ws2Acct := id.MustNew(id.PrefixMailAccount)
	ws2Primary := "sid_" + strings.TrimPrefix(ws2Acct, "mac_")

	aliasSameName := id.MustNew(id.PrefixSendingIdentity)
	aliasNoName := id.MustNew(id.PrefixSendingIdentity)
	aliasNoSig := id.MustNew(id.PrefixSendingIdentity)
	aliasDupEmail := id.MustNew(id.PrefixSendingIdentity)
	aliasLongName := id.MustNew(id.PrefixSendingIdentity)
	longDisplayName := strings.Repeat("LongName", 15) // 120 chars (> 100 limit)

	seedUserAndAccount := func(uID, wID, email, username, aID string) {
		t.Helper()
		if _, err := older.Writer().ExecContext(t.Context(),
			`INSERT INTO users (id, email, username, display_name, password_hash, is_admin, status, storage_slug, created_at, updated_at)
			 VALUES (?, ?, ?, ?, 'hash', 0, 'active', ?, ?, ?)`,
			uID, email, username, username, username, now, now); err != nil {
			t.Fatalf("insert user %s: %v", username, err)
		}
		if _, err := older.Writer().ExecContext(t.Context(),
			`INSERT INTO workspaces (id, user_id, created_at) VALUES (?, ?, ?)`,
			wID, uID, now); err != nil {
			t.Fatalf("insert workspace %s: %v", wID, err)
		}
		if _, err := older.Writer().ExecContext(t.Context(),
			`INSERT INTO mail_accounts (id, workspace_id, name, email, color, provider, imap_host, imap_port, imap_security, imap_username, credential_cipher, state, created_at, updated_at)
			 VALUES (?, ?, ?, ?, '#3b82f6', 'generic', 'imap.example.test', 993, 'tls', ?, 'cipher', 'ready', ?, ?)`,
			aID, wID, username, email, email, now, now); err != nil {
			t.Fatalf("insert account %s: %v", aID, err)
		}
	}

	seedUserAndAccount(ws1User, ws1, "alice@personal.test", "alice", acct1)
	if _, err := older.Writer().ExecContext(t.Context(),
		`INSERT INTO mail_accounts (id, workspace_id, name, email, color, provider, imap_host, imap_port, imap_security, imap_username, credential_cipher, state, created_at, updated_at)
		 VALUES (?, ?, 'Work', 'alice@work.test', '#10b981', 'generic', 'imap.example.test', 993, 'tls', 'alice@work.test', 'cipher', 'ready', ?, ?)`,
		acct2, ws1, later, later); err != nil {
		t.Fatalf("insert acct2: %v", err)
	}
	seedUserAndAccount(ws2User, ws2, "bob@example.test", "bob", ws2Acct)

	// 1. ws1 primary on acct1: display_name "Alice Smith", signature_on_replies = 1.
	if _, err := older.Writer().ExecContext(t.Context(),
		`UPDATE mail_identities SET display_name = 'Alice Smith', signature_html = '<p>Personal Alice</p>', signature_text = 'Personal Alice', signature_on_replies = 1 WHERE id = ?`,
		acct1Primary); err != nil {
		t.Fatalf("update acct1Primary: %v", err)
	}
	// 2. ws1 alias on acct1: same display_name "Alice Smith", different email, signature_on_replies = 0.
	if _, err := older.Writer().ExecContext(t.Context(),
		`INSERT INTO mail_identities (id, workspace_id, mail_account_id, is_primary, email, display_name, signature_html, signature_text, signature_on_replies, created_at, updated_at)
		 VALUES (?, ?, ?, 0, 'alice@alias.test', 'Alice Smith', '<p>Alias Alice</p>', 'Alias Alice', 0, ?, ?)`,
		aliasSameName, ws1, acct1, later, later); err != nil {
		t.Fatalf("insert aliasSameName: %v", err)
	}
	// 3. ws1 alias on acct1: empty display_name, falls back to email, signature_on_replies = 1.
	if _, err := older.Writer().ExecContext(t.Context(),
		`INSERT INTO mail_identities (id, workspace_id, mail_account_id, is_primary, email, display_name, signature_html, signature_text, signature_on_replies, created_at, updated_at)
		 VALUES (?, ?, ?, 0, 'support@example.test', '', '<p>Support 1</p>', 'Support 1', 1, ?, ?)`,
		aliasNoName, ws1, acct1, now, now); err != nil {
		t.Fatalf("insert aliasNoName: %v", err)
	}
	// 4. ws1 alias on acct2: same email 'support@example.test', empty display_name -> disambiguated with (2).
	if _, err := older.Writer().ExecContext(t.Context(),
		`INSERT INTO mail_identities (id, workspace_id, mail_account_id, is_primary, email, display_name, signature_html, signature_text, signature_on_replies, created_at, updated_at)
		 VALUES (?, ?, ?, 0, 'support@example.test', '', '<p>Support 2</p>', 'Support 2', 1, ?, ?)`,
		aliasDupEmail, ws1, acct2, later, later); err != nil {
		t.Fatalf("insert aliasDupEmail: %v", err)
	}
	// 5. ws1 alias with empty signature_html -> must NOT be backfilled.
	if _, err := older.Writer().ExecContext(t.Context(),
		`INSERT INTO mail_identities (id, workspace_id, mail_account_id, is_primary, email, display_name, signature_html, signature_text, signature_on_replies, created_at, updated_at)
		 VALUES (?, ?, ?, 0, 'nosig@example.test', 'No Sig', '', '', 1, ?, ?)`,
		aliasNoSig, ws1, acct1, later, later); err != nil {
		t.Fatalf("insert aliasNoSig: %v", err)
	}
	// 6. ws1 alias with >100-char display_name -> clamped cleanly to <= 100 chars.
	if _, err := older.Writer().ExecContext(t.Context(),
		`INSERT INTO mail_identities (id, workspace_id, mail_account_id, is_primary, email, display_name, signature_html, signature_text, signature_on_replies, created_at, updated_at)
		 VALUES (?, ?, ?, 0, 'long@example.test', ?, '<p>Long</p>', 'Long', 0, ?, ?)`,
		aliasLongName, ws1, acct2, longDisplayName, later, later); err != nil {
		t.Fatalf("insert aliasLongName: %v", err)
	}
	// 7. ws2 primary: same display_name "Alice Smith" in ANOTHER workspace -> stays "Alice Smith".
	if _, err := older.Writer().ExecContext(t.Context(),
		`UPDATE mail_identities SET display_name = 'Alice Smith', signature_html = '<p>Other Workspace</p>', signature_text = 'Other Workspace', signature_on_replies = 1 WHERE id = ?`,
		ws2Primary); err != nil {
		t.Fatalf("update ws2Primary: %v", err)
	}
	// Leave acct2Primary with empty signature_html as well.
	_ = acct2Primary

	if err := older.Close(); err != nil {
		t.Fatalf("close pre-migration db: %v", err)
	}

	// Upgrade to current schema including mail_signatures.
	upgraded, err := db.Open(t.Context(), db.OpenOptions{DataDir: dir})
	if err != nil {
		t.Fatalf("open upgraded db: %v", err)
	}
	defer upgraded.Close()
	if err := upgraded.Migrate(t.Context()); err != nil {
		t.Fatalf("migrate upgraded db: %v", err)
	}

	ws1Sigs, err := upgraded.Queries().ListMailSignatures(t.Context(), ws1)
	if err != nil {
		t.Fatalf("ListMailSignatures(ws1): %v", err)
	}
	if len(ws1Sigs) != 5 {
		t.Fatalf("ws1 backfilled signatures = %d (%+v), want 5", len(ws1Sigs), ws1Sigs)
	}
	ws2Sigs, err := upgraded.Queries().ListMailSignatures(t.Context(), ws2)
	if err != nil {
		t.Fatalf("ListMailSignatures(ws2): %v", err)
	}
	if len(ws2Sigs) != 1 {
		t.Fatalf("ws2 backfilled signatures = %d (%+v), want 1", len(ws2Sigs), ws2Sigs)
	}

	// Verify all generated IDs are unique valid UUIDv7 sig_ IDs and names are <= 100 runes.
	sigByID := make(map[string]sqlcgen.MailSignature)
	for _, s := range append(append([]sqlcgen.MailSignature(nil), ws1Sigs...), ws2Sigs...) {
		if !id.IsValid(id.PrefixMailSignature, s.ID) {
			t.Fatalf("backfilled signature ID %q is not a valid sig_ UUIDv7", s.ID)
		}
		if _, dup := sigByID[s.ID]; dup {
			t.Fatalf("duplicate backfilled signature ID %q", s.ID)
		}
		if utf8.RuneCountInString(s.Name) > 100 || s.Name == "" {
			t.Fatalf("backfilled signature name %q out of bounds", s.Name)
		}
		sigByID[s.ID] = s
	}

	checkBackfilled := func(wsID, identID, wantName, wantHTML, wantText string, wantOnReplies bool) sqlcgen.MailIdentity {
		t.Helper()
		ident, err := upgraded.Queries().GetMailIdentity(t.Context(), sqlcgen.GetMailIdentityParams{WorkspaceID: wsID, ID: identID})
		if err != nil {
			t.Fatalf("GetMailIdentity(%s): %v", identID, err)
		}
		if ident.NewSignatureID == "" {
			t.Fatalf("identity %s missing new_signature_id", identID)
		}
		if wantOnReplies && ident.ReplySignatureID != ident.NewSignatureID {
			t.Fatalf("identity %s reply_signature_id = %q, want %q", identID, ident.ReplySignatureID, ident.NewSignatureID)
		}
		if !wantOnReplies && ident.ReplySignatureID != "" {
			t.Fatalf("identity %s reply_signature_id = %q, want empty", identID, ident.ReplySignatureID)
		}
		// Legacy columns stay dormant and intact.
		if ident.SignatureHtml != wantHTML || ident.SignatureText != wantText {
			t.Fatalf("identity %s legacy columns altered: html=%q text=%q", identID, ident.SignatureHtml, ident.SignatureText)
		}
		sig, ok := sigByID[ident.NewSignatureID]
		if !ok {
			t.Fatalf("identity %s points to missing signature %q", identID, ident.NewSignatureID)
		}
		if sig.WorkspaceID != wsID || sig.Name != wantName || sig.BodyHtml != wantHTML || sig.BodyText != wantText {
			t.Fatalf("backfilled signature for %s = %+v, want ws=%s name=%q html=%q text=%q", identID, sig, wsID, wantName, wantHTML, wantText)
		}
		return ident
	}

	primaryRow := checkBackfilled(ws1, acct1Primary, "Alice Smith (alice@personal.test)", "<p>Personal Alice</p>", "Personal Alice", true)
	checkBackfilled(ws1, aliasSameName, "Alice Smith (alice@alias.test)", "<p>Alias Alice</p>", "Alias Alice", false)
	checkBackfilled(ws1, aliasNoName, "support@example.test", "<p>Support 1</p>", "Support 1", true)
	checkBackfilled(ws1, aliasDupEmail, "support@example.test (2)", "<p>Support 2</p>", "Support 2", true)
	checkBackfilled(ws1, aliasLongName, longDisplayName[:100], "<p>Long</p>", "Long", false)
	checkBackfilled(ws2, ws2Primary, "Alice Smith", "<p>Other Workspace</p>", "Other Workspace", true)

	// Identities with empty signature_html were NOT backfilled.
	for _, identID := range []string{aliasNoSig, acct2Primary} {
		ident, err := upgraded.Queries().GetMailIdentity(t.Context(), sqlcgen.GetMailIdentityParams{WorkspaceID: ws1, ID: identID})
		if err != nil {
			t.Fatalf("GetMailIdentity(%s): %v", identID, err)
		}
		if ident.NewSignatureID != "" || ident.ReplySignatureID != "" {
			t.Fatalf("empty-signature identity %s got backfilled refs: new=%q reply=%q", identID, ident.NewSignatureID, ident.ReplySignatureID)
		}
	}

	// Verify the Service can update and delete a backfilled signature end-to-end.
	ring, err := crypto.LoadKeyRing("", "", dir)
	if err != nil {
		t.Fatalf("LoadKeyRing: %v", err)
	}
	clk := clock.NewFake(time.Date(2026, 11, 30, 12, 0, 0, 0, time.UTC))
	crypt, err := crypto.NewService(upgraded, ring, clk)
	if err != nil {
		t.Fatalf("crypto.NewService: %v", err)
	}
	t.Cleanup(crypt.Close)
	svc, err := mail.NewService(mail.Options{Store: upgraded, Crypto: crypt, Clock: clk})
	if err != nil {
		t.Fatalf("mail.NewService: %v", err)
	}
	t.Cleanup(func() { _ = svc.Close() })

	backfilledSig := sigByID[primaryRow.NewSignatureID]
	edited, err := svc.UpdateSignature(t.Context(), ws1, ws1User, backfilledSig.ID, `"`+backfilledSig.ID+`-1"`, mail.SignaturePatch{
		Name: strPtr("Personal Updated"),
	})
	if err != nil {
		t.Fatalf("UpdateSignature(backfilled): %v", err)
	}
	if err := svc.DeleteSignature(t.Context(), ws1, ws1User, edited.ID, edited.ETag); err != nil {
		t.Fatalf("DeleteSignature(backfilled): %v", err)
	}
	afterDelete, err := upgraded.Queries().GetMailIdentity(t.Context(), sqlcgen.GetMailIdentityParams{WorkspaceID: ws1, ID: acct1Primary})
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		t.Fatalf("GetMailIdentity(afterDelete): %v", err)
	}
	if afterDelete.NewSignatureID != "" || afterDelete.ReplySignatureID != "" {
		t.Fatalf("deleting backfilled signature left refs on identity: new=%q reply=%q", afterDelete.NewSignatureID, afterDelete.ReplySignatureID)
	}
}
