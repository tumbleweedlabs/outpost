---
status: accepted
---

# Multi-User Auth, OIDC, DAV Credentials, and At-Rest Credential Encryption

Outpost supports multi-user Instances with a simple two-role model (boolean **Admin** flag on `User`, ≥1 Admin required), built-in password+TOTP login alongside an optional single external OIDC provider (built-in only, hybrid, or OIDC-only modes), server-side web sessions, OAuth 2.0 Authorization Code + PKCE for future native/API clients, strictly DAV-scoped **App Passwords** for CalDAV/CardDAV, and server-decryptable **envelope AEAD encryption** rooted in a versioned Instance Master Key for saved external credentials.

## Summary of Architecture

- **Bootstrap, provisioning & lifecycle**:
  - First Admin `User` is created via a one-time web setup wizard (auto-disabled once the first `User` exists), with optional env/CLI bootstrap for headless deploys and CLI break-glass commands (switch OIDC-only back to hybrid, reset Admin password, disable Admin TOTP).
  - Invite-only by default (Admin-created `User`s or single-use expiring invite links), with opt-in Instance toggles for open self-registration and OIDC JIT provisioning.
  - Invites and Admin-initiated password/TOTP resets are **link-first** (copyable single-use, expiring URLs in Admin UI/CLI, zero SMTP required), with optional Instance outbound SMTP relay configuration for automated emails.
  - **Suspend `User`** immediately revokes web sessions, OAuth tokens, and App Passwords, halts background mail/calendar/contact sync, and pauses their `Share Link`s. **Delete `User`** purges DB records, encrypted credentials, and `Workspace` metadata while letting the Admin explicitly choose whether to purge or retain plain Drive/Notes files on the `Storage Backend` (default: purge with confirmation).
- **Built-in login & OIDC coexistence**:
  - Built-in login uses **Argon2id** password hashing and optional per-User **TOTP MFA** with single-use recovery codes (Passkeys/WebAuthn deferred post-MVP).
  - Single external OIDC provider in MVP (DB schema keyed by `(issuer, subject)` for future multi-IdP); OIDC-only `User`s have no local password.
  - OIDC identities bind strictly by `(issuer, subject)` and require explicit linking from User Settings by default; auto-linking by email is off by default and requires an Admin opt-in flag plus `email_verified: true`.
  - Optional `allowed_groups` claim filter; `Admin` status is managed inside Outpost by default (optional `admin_groups` sync toggle, off by default); logout is local by default (optional OIDC RP-Initiated Logout toggle).
- **Web sessions & client-agnostic API auth**:
  - Web UI uses opaque, server-side, revocable session cookies (`HttpOnly`, `Secure`, `SameSite=Lax`, hashed in DB, per-device session management), 30-day sliding / 90-day absolute defaults (configurable per-Instance), `SameSite=Lax` + `Origin`/`Sec-Fetch-Site` CSRF verification, and step-up re-authentication for sensitive security settings.
  - Native/API clients use **OAuth 2.0 Authorization Code + PKCE** (`S256` required, public clients with well-known first-party client IDs) issuing **opaque 15-minute access tokens** (instant revocation) and **opaque rotating refresh tokens** (30-day idle / 90-day max defaults, configurable per-Instance) with reuse detection and a **15–30 second rotation grace window** to avoid false-positive family revocation on flaky network retries. Coarse scopes in MVP: `workspace:read`, `workspace:write`, `dav`, `admin`, `offline_access`. Personal Access Tokens (PATs) for scripts/CLI are deferred post-MVP.
- **CalDAV / CardDAV client authentication**:
  - Per-User revocable **App Passwords** strictly scoped to `dav` only (optional read-only vs. read-write, default read-write); the `User`'s primary login password is rejected on DAV endpoints.
  - High-entropy ≥128-bit prefixed random tokens (`op_dav_<prefix>_<secret>`), verified via constant-time **HMAC-SHA256** (keyed with an HKDF subkey derived from the Instance Master Key) with user-editable **label** and **`last_used_at`** tracking.
  - OAuth 2.0 Bearer tokens with `dav` scope are also accepted on DAV endpoints.
- **At-rest encryption & key management**:
  - Envelope AEAD encryption (**XChaCha20-Poly1305** preferred for 192-bit random nonces; AES-256-GCM as acceptable equivalent; versioned algorithm + `key_id`): **per-User 256-bit DEK** (for `Mail Account` and external calendar/contact sync credentials) + **Instance 256-bit DEK** (for OIDC `client_secret` and optional Instance SMTP relay secret), with AEAD Associated Data binding `(user_id, record_id, purpose)`.
  - **Instance Master Key** supplied via `OUTPOST_MASTER_KEY` or `OUTPOST_MASTER_KEY_FILE` (multi-key ring during rotation). If unset on first boot, Outpost auto-generates a `0600` key file in the Instance data directory with a prominent startup log and Admin UI backup warning.
  - Offline rotation via `outpost keys rotate` CLI with the server stopped, under the data-directory lock, re-wrapping Instance and per-User DEKs from the old key ID to a fresh key ID in one audited transaction without re-encrypting stored data. Because App Passwords store only HMAC digests keyed by the Master Key ID that created them, retiring an old key invalidates App Passwords signed under it (generated-file rotation revokes and audits them in the same transaction; environment and explicit-file operators can keep the old key as a secondary ring entry during transition or remove it right away).
  - Startup fails fast if the configured Master Key is missing or cannot unwrap a stored DEK. Restore the original key to recover its credentials. If it is permanently lost, stop Outpost and run [`outpost keys reset-unreadable --confirm`](../account-api.md#instance-master-key-recovery) with the remaining keys available. The command removes unreadable wrapped DEKs and their dependent ciphertext in one audited transaction. Startup then provisions fresh DEKs for affected owners.

## Considered Options

- **Password-derived encryption keys (zero-knowledge credential vault)**: Rejected because background IMAP `IDLE` and periodic CalDAV/CardDAV/Google polling must run while the `User` is offline, and OIDC-only `User`s have no Outpost password.
- **Stateless JWT access tokens**: Rejected in favor of opaque access tokens because self-hosted Instances have low request concurrency where cached/indexed lookups take sub-millisecond time while guaranteeing immediate revocation on `User` suspension or device logout.
- **Allowing primary login passwords on CalDAV/CardDAV**: Rejected because it breaks for OIDC-only and TOTP-enabled `User`s and prevents revoking a lost device without rotating the primary login password.
- **Argon2id hashing for App Passwords**: Rejected because DAV sync clients fire bursts of HTTP Basic requests; ≥128-bit random secrets verified via keyed HMAC-SHA256 resist brute force without taxing low-power self-hosted hardware.
- **Mandatory SMTP for invites/resets or operator-supplied Master Key on first boot**: Rejected to preserve zero-config `docker compose up` while supporting production secret injection and optional SMTP relay.
- **Online/zero-downtime `outpost keys rotate` against a running server** *(tried and dropped)*: Originally planned as live rotation, dropped in favor of offline rotation under the data-directory lock so all DEK re-wraps, key-file transitions, and audit writes happen atomically without racing a running server's in-memory DEK cache.

## Consequences

- **Cryptographic shredding on User deletion**: Destroying a `User`'s wrapped DEK immediately renders all their saved external credentials undecryptable, while leaving the Admin free to retain or purge plain Drive/Notes files on the `Storage Backend`.
- **Non-destructive Master Key loss boundary**: The offline reset preserves Users, password hashes, OIDC identity bindings, Workspaces, Drive, Notes, and credentials protected by still-readable DEKs. Affected Users re-enroll TOTP and reissue App Passwords whose signing keys were lost. The operator restores any required OIDC client secret from the provider. Future storage for Mail Account, Sync Connection, and SMTP credentials must clear the corresponding unreadable secrets while preserving account and Workspace data.
- **Uniform future native client auth**: Desktop and mobile apps authenticate through one browser-based OAuth 2.0 PKCE flow regardless of whether an Instance uses built-in passwords, TOTP MFA, or OIDC-only login.
- **Deferred scope**: Passkeys/WebAuthn and Personal Access Tokens (PATs) are explicitly deferred post-MVP (PATs tracked as a separate enhancement issue).
