package shares_test

import (
	"errors"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/shares"
)

func TestPasswordUnlockLifecycleAndPolicyInvalidation(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	h := newSharesHarness(t)
	alice := h.newOwner("alice")
	file := h.uploadFile(alice, "", "secret.txt", []byte("classified bytes"))

	// Unprotected link resolves without unlock, and UnlockPublic returns ErrUnavailable.
	openLink, openTok := h.createShare(alice, shares.CreateInput{ItemID: file.ID, Label: "Open"})
	resolvedOpen, err := h.shares.ResolvePublic(ctx, openTok, "203.0.113.1", "")
	if err != nil || resolvedOpen.ShareID != openLink.ID || resolvedOpen.PasswordProtected {
		t.Fatalf("ResolvePublic(open) = (%+v, %v)", resolvedOpen, err)
	}
	if _, err := h.shares.UnlockPublic(ctx, openTok, "203.0.113.1", "anything"); !errors.Is(err, shares.ErrUnavailable) {
		t.Fatalf("UnlockPublic(open) err = %v, want ErrUnavailable", err)
	}

	// Password-protected link.
	pw1 := "first strong passphrase"
	link, tok := h.createShare(alice, shares.CreateInput{
		ItemID:   file.ID,
		Label:    "Protected",
		Password: &pw1,
	})
	if !link.PasswordProtected || !link.CanRevealPassword {
		t.Fatalf("expected PasswordProtected & CanRevealPassword on created link: %+v", link)
	}

	// ResolvePublicPage succeeds without unlock so the HTML shell can render.
	pageRes, err := h.shares.ResolvePublicPage(ctx, tok, "203.0.113.2")
	if err != nil || !pageRes.PasswordProtected || pageRes.ShareID != link.ID {
		t.Fatalf("ResolvePublicPage = (%+v, %v)", pageRes, err)
	}

	// ResolvePublic and OpenPublicDownload fail with ErrLocked without a valid grant.
	for _, badCookie := range []string{"", "not-a-grant", "9999999999.AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"} {
		if _, err := h.shares.ResolvePublic(ctx, tok, "203.0.113.2", badCookie); !errors.Is(err, shares.ErrLocked) {
			t.Fatalf("ResolvePublic(badCookie=%q) err = %v, want ErrLocked", badCookie, err)
		}
	}
	if _, _, err := h.shares.OpenPublicDownload(ctx, tok, "203.0.113.2", "", "", false); !errors.Is(err, shares.ErrLocked) {
		t.Fatalf("OpenPublicDownload(locked) err = %v, want ErrLocked", err)
	}

	// Empty, wrong, and oversized passwords all fail with ErrLocked.
	for _, badPW := range []string{"", "wrong passphrase", strings.Repeat("x", auth.MaxPasswordByteCount+1)} {
		if _, err := h.shares.UnlockPublic(ctx, tok, "203.0.113.3", badPW); !errors.Is(err, shares.ErrLocked) {
			t.Fatalf("UnlockPublic(len=%d) err = %v, want ErrLocked", len(badPW), err)
		}
	}

	// Correct password issues a signed unlock grant that permits metadata & download.
	grant1, err := h.shares.UnlockPublic(ctx, tok, "203.0.113.4", pw1)
	if err != nil || grant1 == "" {
		t.Fatalf("UnlockPublic(pw1) = (%q, %v)", grant1, err)
	}
	resolved, err := h.shares.ResolvePublic(ctx, tok, "203.0.113.4", grant1)
	if err != nil || resolved.Share.Name != "secret.txt" || resolved.Share.SizeBytes != int64(len("classified bytes")) {
		t.Fatalf("ResolvePublic(unlocked) = (%+v, %v)", resolved, err)
	}
	_, content, err := h.shares.OpenPublicDownload(ctx, tok, "203.0.113.4", grant1, "", false)
	if err != nil {
		t.Fatalf("OpenPublicDownload(unlocked): %v", err)
	}
	gotBytes, err := io.ReadAll(content.Reader)
	_ = content.Reader.Close()
	if err != nil || string(gotBytes) != "classified bytes" {
		t.Fatalf("downloaded bytes = (%q, %v), want %q", string(gotBytes), err, "classified bytes")
	}

	// Advancing fake clock to exact UnlockLifetime expires the grant.
	h.clock.Advance(shares.UnlockLifetime)
	if _, err := h.shares.ResolvePublic(ctx, tok, "203.0.113.4", grant1); !errors.Is(err, shares.ErrLocked) {
		t.Fatalf("ResolvePublic after UnlockLifetime err = %v, want ErrLocked", err)
	}

	// Re-unlock, then rotate password: old grant must immediately stop working.
	grant2, err := h.shares.UnlockPublic(ctx, tok, "203.0.113.5", pw1)
	if err != nil {
		t.Fatalf("re-unlock: %v", err)
	}
	pw2 := "second strong passphrase"
	if _, err := h.shares.Update(ctx, alice.principal(nil), link.ID, shares.UpdateInput{Password: &pw2}, "198.51.100.1"); err != nil {
		t.Fatalf("Update password: %v", err)
	}
	if _, err := h.shares.ResolvePublic(ctx, tok, "203.0.113.5", grant2); !errors.Is(err, shares.ErrLocked) {
		t.Fatalf("old grant after password rotation err = %v, want ErrLocked", err)
	}
	if _, err := h.shares.UnlockPublic(ctx, tok, "203.0.113.5", pw1); !errors.Is(err, shares.ErrLocked) {
		t.Fatalf("old password after rotation err = %v, want ErrLocked", err)
	}
	grant3, err := h.shares.UnlockPublic(ctx, tok, "203.0.113.5", pw2)
	if err != nil {
		t.Fatalf("UnlockPublic(pw2): %v", err)
	}
	if _, err := h.shares.ResolvePublic(ctx, tok, "203.0.113.5", grant3); err != nil {
		t.Fatalf("ResolvePublic(grant3): %v", err)
	}

	// Toggling SharesEnabled off and back on via ApplyConfig bumps unlockEpoch
	// and invalidates existing grants even after sharing resumes.
	h.applyConfig(func(c *config.Config) { c.SharesEnabled = false })
	h.applyConfig(func(c *config.Config) { c.SharesEnabled = true })
	if _, err := h.shares.ResolvePublic(ctx, tok, "203.0.113.5", grant3); !errors.Is(err, shares.ErrLocked) {
		t.Fatalf("grant3 after SharesEnabled toggle err = %v, want ErrLocked", err)
	}

	// Removing the file on disk returns ErrUnavailable even when no unlock cookie
	// is supplied (so missing targets never leak via ErrLocked).
	if err := os.Remove(filepath.Join(h.workspaceRoot(alice), "secret.txt")); err != nil {
		t.Fatalf("remove secret.txt: %v", err)
	}
	if _, err := h.shares.ResolvePublic(ctx, tok, "203.0.113.6", ""); !errors.Is(err, shares.ErrUnavailable) {
		t.Fatalf("ResolvePublic(missing target, no cookie) err = %v, want ErrUnavailable", err)
	}
	if _, _, err := h.shares.OpenPublicDownload(ctx, tok, "203.0.113.6", "", "", false); !errors.Is(err, shares.ErrUnavailable) {
		t.Fatalf("OpenPublicDownload(missing target, no cookie) err = %v, want ErrUnavailable", err)
	}

	// Restore file on disk and verify clearing the password removes lock.
	if err := os.WriteFile(filepath.Join(h.workspaceRoot(alice), "secret.txt"), []byte("restored"), 0o600); err != nil {
		t.Fatalf("restore secret.txt: %v", err)
	}
	cleared, err := h.shares.Update(ctx, alice.principal(nil), link.ID, shares.UpdateInput{ClearPassword: true}, "198.51.100.1")
	if err != nil || cleared.PasswordProtected || cleared.CanRevealPassword {
		t.Fatalf("Update(ClearPassword) = (%+v, %v)", cleared, err)
	}
	if _, err := h.shares.ResolvePublic(ctx, tok, "203.0.113.7", ""); err != nil {
		t.Fatalf("ResolvePublic after ClearPassword: %v", err)
	}
}

func TestRecoverablePasswordDecryption(t *testing.T) {
	t.Parallel()
	ctx := t.Context()
	h := newSharesHarness(t)
	alice := h.newOwner("alice")
	bob := h.newOwner("bob")
	file := h.uploadFile(alice, "", "passwords.txt", []byte("payload"))

	pw1 := "initial recoverable secret"
	link, _ := h.createShare(alice, shares.CreateInput{
		ItemID:   file.ID,
		Label:    "Protected",
		Password: &pw1,
	})

	// Non-session auth and missing step-up fail with auth.ErrStepUpRequired.
	if _, err := h.shares.RevealPassword(ctx, alice.oauthPrincipal(), link.ID); !errors.Is(err, auth.ErrStepUpRequired) {
		t.Fatalf("RevealPassword(oauth) err = %v, want auth.ErrStepUpRequired", err)
	}
	if _, err := h.shares.RevealPassword(ctx, alice.principal(nil), link.ID); !errors.Is(err, auth.ErrStepUpRequired) {
		t.Fatalf("RevealPassword(no step-up) err = %v, want auth.ErrStepUpRequired", err)
	}

	// Cross-workspace / non-owner returns ErrNotFound even without step-up.
	if _, err := h.shares.RevealPassword(ctx, bob.principal(nil), link.ID); !errors.Is(err, shares.ErrNotFound) {
		t.Fatalf("RevealPassword(bob) err = %v, want ErrNotFound", err)
	}
	if _, err := h.shares.RevealPassword(ctx, alice.principal(nil), "invalid_id"); !errors.Is(err, shares.ErrNotFound) {
		t.Fatalf("RevealPassword(invalid id) err = %v, want ErrNotFound", err)
	}

	// Fresh step-up returns the exact plaintext password.
	stepUpAt := h.clock.Now()
	got, err := h.shares.RevealPassword(ctx, alice.principal(&stepUpAt), link.ID)
	if err != nil || got != pw1 {
		t.Fatalf("RevealPassword = (%q, %v), want %q", got, err, pw1)
	}

	// Step-up expires at the exact auth.StepUpWindow boundary.
	h.clock.Advance(auth.StepUpWindow)
	if _, err := h.shares.RevealPassword(ctx, alice.principal(&stepUpAt), link.ID); !errors.Is(err, auth.ErrStepUpRequired) {
		t.Fatalf("RevealPassword after StepUpWindow err = %v, want auth.ErrStepUpRequired", err)
	}

	// Updating the password updates the recoverable copy.
	pw2 := "rotated recoverable secret"
	if _, err := h.shares.Update(ctx, alice.principal(nil), link.ID, shares.UpdateInput{Password: &pw2}, "198.51.100.1"); err != nil {
		t.Fatalf("Update password: %v", err)
	}
	freshStepUp := h.clock.Now()
	got2, err := h.shares.RevealPassword(ctx, alice.principal(&freshStepUp), link.ID)
	if err != nil || got2 != pw2 {
		t.Fatalf("RevealPassword after rotate = (%q, %v), want %q", got2, err, pw2)
	}

	// Clearing the password makes the copy unavailable.
	if _, err := h.shares.Update(ctx, alice.principal(nil), link.ID, shares.UpdateInput{ClearPassword: true}, "198.51.100.1"); err != nil {
		t.Fatalf("ClearPassword: %v", err)
	}
	if _, err := h.shares.RevealPassword(ctx, alice.principal(&freshStepUp), link.ID); !errors.Is(err, shares.ErrPasswordCopyUnavailable) {
		t.Fatalf("RevealPassword after clear err = %v, want ErrPasswordCopyUnavailable", err)
	}

	// Revoked password-protected link reports ErrPasswordCopyUnavailable.
	pw3 := "revoked share secret"
	link2, _ := h.createShare(alice, shares.CreateInput{ItemID: file.ID, Password: &pw3})
	if err := h.shares.Revoke(ctx, alice.principal(nil), link2.ID, "198.51.100.1"); err != nil {
		t.Fatalf("Revoke(link2): %v", err)
	}
	if _, err := h.shares.RevealPassword(ctx, alice.principal(&freshStepUp), link2.ID); !errors.Is(err, shares.ErrPasswordCopyUnavailable) {
		t.Fatalf("RevealPassword(revoked) err = %v, want ErrPasswordCopyUnavailable", err)
	}
}
