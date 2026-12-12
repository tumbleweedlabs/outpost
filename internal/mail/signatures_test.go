package mail_test

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/mail"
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
			Email: "mixed@example.test", DisplayName: "Mixed",
			CreatedAt: now, UpdatedAt: now,
		}); err != nil {
			return err
		}
		if _, err := q.CreateMailIdentity(ctx, sqlcgen.CreateMailIdentityParams{
			ID: aliasOtherID, WorkspaceID: workspaceID, MailAccountID: acctID,
			Email: "other@example.test", DisplayName: "Other",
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

