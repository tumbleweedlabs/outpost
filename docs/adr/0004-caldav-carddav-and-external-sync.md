---
status: accepted
---

# Embedded CalDAV/CardDAV Server and External Provider Sync Strategy

Outpost will embed a **pure-Go CalDAV/CardDAV server** directly inside its single binary (extending `emersion/go-webdav` over `outpost.db` with lossless raw `.ics`/`.vcf` storage, indexed columns, `VEVENT`-only MVP scope, and immutable create-time pretty-slug DAV URLs) and sync external providers through **two connectors plus a read-only `.ics` feed poller** (Generic CalDAV/CardDAV + Google Calendar v3/People v1 REST) using **two-way default sync with opt-in DAV hub re-exposure**, **local-first commit + durable async push**, **adaptive incremental polling with opt-in Google Calendar webhooks**, and **remote-wins conflict handling with preserved reviewable Sync Conflicts**.

## Summary of Architecture

- **Embedded Go CalDAV/CardDAV server over `outpost.db`**:
  - Mounted directly as raw `net/http` handlers on Outpost's `chi` router ([ADR-0003](0003-core-tech-stack-and-packaging.md)) backed by `outpost.db`, eliminating secondary PHP/Python runtimes, dual storage, and local sync echo loops.
  - Extends/forks `emersion/go-webdav` (MIT) alongside `emersion/go-ical` and `emersion/go-vcard` (MIT) to add server-side **RFC 6578 `sync-collection`**, **`CS:getctag`**, CalDAV **`PROPPATCH`**, and Apple properties (`apple:calendar-color`, `apple:calendar-order`).
  - Stores **lossless raw `.ics` / `.vcf` payloads** alongside parsed, indexed SQLite + FTS5 columns and monotonic per-collection sync revisions, preserving vCard 3.0 & 4.0 fields including Apple separate-card contact groups (`X-ADDRESSBOOKSERVER-KIND:group`) and custom labels (`X-ABLABEL`) verbatim.
  - Gated early by an automated protocol-conformance test suite covering `/.well-known` discovery, `sync-collection` + `403 valid-sync-token`, `multiget`, `If-Match`/`If-None-Match`, and Apple Calendar/Contacts, DAVx⁵, and Thunderbird fixtures.
  - The embedded server adapts `emersion/go-webdav`'s MIT-licensed property response code and owns request routing and object storage. The upstream CalDAV backend passes parsed Calendar objects and re-encodes them for reads. The Outpost adapter commits and serves the original bytes so a DAV ETag and a browser ETag identify the same version of an object.
  - Collection reports and incremental sync extend this adapter. The Apple Calendar and Thunderbird request fixtures and the applicable DAVx⁵ traces must cover any unconditional PUT/DELETE and WebDAV `If` headers. Existing object replacement and deletion require a matching ETag to protect edits from other clients.
- **MVP protocol scope**:
  - **Events (`VEVENT`) only** in MVP (`supported-calendar-component-set`); `VTODO` tasks/reminders are deferred post-MVP, and any `VTODO` items present on external CalDAV calendars are ignored non-destructively (never deleted remotely).
  - **Server-side CalDAV Scheduling (RFC 6638)** is deferred post-MVP: external synced calendars keep delegating invite/RSVP delivery to their upstream provider (Google, iCloud, Fastmail), while Outpost-native calendars handle invites/RSVPs through Outpost's Email pillar (`.ics` attachments), preserving [ADR-0002](0002-multi-user-auth-and-credential-encryption.md)'s zero-SMTP-required default.
- **Native client auth, immutable pretty-slug DAV URLs & credential storage**:
  - Authenticates native DAV clients per `User` via revocable `dav`-scoped **App Passwords** (`op_dav_...`, optional read-only vs. read-write, verified via HMAC-SHA256) or OAuth 2.0 Bearer tokens with `dav` scope ([ADR-0002](0002-multi-user-auth-and-credential-encryption.md)); primary login passwords are rejected on DAV endpoints and every request enforces `workspace_id` isolation and App Password write permissions.
  - Auto-discovery (`/.well-known/caldav` and `/.well-known/carddav`) redirects to `/dav/`. Collection URLs use **immutable create-time pretty slugs**:
    - Principal: `/dav/<handle>/`
    - Calendar: `/dav/<handle>/calendars/<slug>/`
    - Address Book: `/dav/<handle>/contacts/<slug>/`
  - `<handle>` is distinct from mutable `email` and `display_name`, and `<slug>` is generated once at creation and never mutated when `DAV:displayname` is renamed — keeping URLs human-readable without breaking already-configured native clients or requiring DAV redirect tables.
  - Internal `calendar_id` / `addressbook_id` is embedded inside `DAV:sync-token` and `CS:getctag` so deleting and recreating a collection with the same slug cleanly invalidates stale client tokens (`403 valid-sync-token` / changed CTag) and forces a clean client resync. The DAV revision tracks collection changes visible to DAV clients. Calendar visibility in the Outpost UI does not advance it.
  - **External OAuth & credential encryption**: Instance-level BYO OAuth 2.0 Client ID/Secret (Google, optional Fastmail OAuth) are configured by the `Admin` and encrypted at rest under the **Instance DEK**, while each `User`'s connected OAuth access/refresh tokens and external DAV app passwords are encrypted under their **per-User DEK** via XChaCha20-Poly1305 AEAD bound to `(user_id, record_id, purpose)` ([ADR-0002](0002-multi-user-auth-and-credential-encryption.md)).
- **Hub model & external provider connectors**:
  - External **Sync Connections** sync **two-way (read-write) by default** with a per-connection or per-collection read-only toggle (plus automatic read-only enforcement when the remote provider forbids writes).
  - External `Calendar`s and `Address Book`s can be re-exposed through Outpost's own CalDAV/CardDAV server via a per-collection **"expose over DAV" toggle (off by default for external collections)** — enabling single-hub workflows across desktop/mobile apps without causing instant duplicate calendars on phones already signed into iCloud or Google.
  - **Three external ingestion paths**:
    1. **Generic CalDAV/CardDAV connector** (`emersion/go-webdav` client, RFC 6764 discovery, RFC 6578 `sync-collection` with `CS:getctag`/`PROPFIND`/`multiget` fallback, HTTP Basic/App-Password + OAuth 2.0 Bearer) covering **iCloud** (app-specific password), **Fastmail** (app password or OAuth 2.0), Nextcloud, Radicale, Baïkal, mailbox.org, and arbitrary standard DAV servers.
    2. **Dedicated Google REST connector** (**Google Calendar API v3** + **Google People API v1** over OAuth 2.0) providing calendar list/color discovery, calendar creation, first-class Google contact groups, and optional Calendar push webhooks.
    3. **Read-only `.ics` feed URL poller** for web-calendar subscriptions (respecting HTTP `ETag` and `If-Modified-Since`).
- **Outbound push, adaptive polling & opt-in Google webhooks**:
  - **Outbound**: Local edits commit immediately to `outpost.db` (keeping the web UI responsive and avoiding native DAV client timeouts) and enqueue an immediate durable async push job on the SQLite job queue ([ADR-0003](0003-core-tech-stack-and-packaging.md)) with exponential backoff retries and a visible per-item/per-connection error badge on persistent failure.
  - **Inbound**: Adaptive incremental polling (`sync-collection`/`CTag` for DAV; `syncToken` for Google) — ~2–5 minutes while the `User` is active (Instance-configurable), backing off to ~15–30 minutes when idle, ~60 minutes for read-only `.ics` URL feeds, plus manual "Sync now". Expired sync tokens (`410 Gone`, Google People API's 7-day `EXPIRED_SYNC_TOKEN`) recover automatically via UID-reconciling full resync.
  - **Optional Google Calendar `watch` webhooks**: Strictly opt-in when the Instance has a configured publicly reachable CA-signed HTTPS URL, with automatic channel renewal before expiry and adaptive polling retained as fallback (Google People API has no push webhooks and always polls).
- **Conflict resolution & deletion safety**:
  - Optimistic concurrency tracks `(provider_etag, local_etag, sync_revision)` per item and sends conditional write headers (`If-Match` on updates/deletes; `If-None-Match: *` on creates) so unseen remote edits are never silently overwritten.
  - On conflict (`412 Precondition Failed` / ETag mismatch), **remote wins as the canonical live copy** while the conflicting local edit is preserved in a reviewable **Sync Conflict** record surfaced in the UI ("Keep remote", "Overwrite remote with my edit", or "Duplicate as separate item"), with optional per-connection silent `remote-wins` or `local-wins` overrides.
  - **Safe disconnect**: Disconnecting a `Sync Connection` explicitly prompts the `User` to either **remove synced data from Outpost** (default) or **detach and keep a local Outpost-hosted copy**.
  - **Mass-deletion guard**: Expired-token full resyncs reconcile by UID rather than wiping before re-importing; an unexpected empty-collection response from a remote server for a previously populated collection pauses local deletion and warns the `User` instead of silently wiping items.

## Considered Options

- **Sidecar OSS DAV server (Davis wrapping `sabre/dav` or Radicale)**: Delivers day-one Apple/DAVx⁵ quirk handling, but introduces a PHP or Python runtime, breaks Outpost's single-binary bare-metal deployment, duplicates calendar/contact state, and adds local sync/echo-loop complexity between web UI, unified search, external sync, and the sidecar.
- **UI-only external sync (no DAV hub re-exposure) or read-only external mirror in MVP**: UI-only prevents single-endpoint hub setups on Thunderbird/Android/Linux; read-only external sync makes Outpost unusable as a daily driver for Users migrating from Google or iCloud.
- **Routing Google through generic CalDAV v2 / CardDAV**: Reduces connector code to one protocol, but still requires OAuth 2.0 while losing `MKCALENDAR`, calendar list/color richness, native Google contact groups, and optional Calendar `watch` webhooks.
- **Synchronous blocking write-through + fixed-interval polling**: Immediately surfaces provider errors on save and skips webhook renewal, but causes native DAV client timeouts and slow web saves during third-party hiccups while wasting API quota during idle periods.
- **Automatic last-write-wins (timestamp) or always-duplicate conflicts**: Timestamp LWW risks silent data loss due to client clock drift and un-bumped `LAST-MODIFIED` values; always-duplicating clutters synced calendars and phones with `(Conflict)` entries.
- **`VTODO` tasks or RFC 6638 CalDAV Scheduling in MVP**: `VTODO` adds a second calendar object model outside Outpost's five MVP pillars (and lacks CalDAV parity with Google Tasks); RFC 6638 scheduling effectively mandates outbound SMTP and adds complex iTIP/iMIP anti-spoofing surface.
- **Raw UUID or mutable-slug DAV URLs**: Raw UUIDs hurt debuggability and manual inspection; mutable username/title slugs break already-configured native clients on email or calendar rename.

## Consequences

- **Upfront Go DAV conformance investment**: Extending `emersion/go-webdav` with RFC 6578 `sync-collection`, `CS:getctag`, `PROPPATCH`, and Apple properties must be paired from day one with automated protocol-conformance tests against Apple Calendar/Contacts, DAVx⁵, and Thunderbird traces.
- **Immutable identity schema invariants**: `User` records require an immutable `handle` distinct from mutable `email`/`display_name`, `Calendar`/`Address Book` records require an immutable create-time `slug`, and `sync-token`/`CTag` generation must encode the internal collection ID alongside the monotonic revision.
- **Downstream UI & administration scope**: The Calendar & Contacts web UI design must include Sync Conflict resolution controls, Sync Connection management (read-only toggle, DAV hub exposure toggle, safe disconnect flow), and error badges; Instance Admin settings must support BYO Google/Fastmail OAuth credentials, configurable polling intervals, and opt-in Google Calendar webhook configuration.
- **Clean post-MVP extension seams**: The shared sync-engine interface cleanly accommodates future Microsoft Graph (Outlook.com/M365), `VTODO` task lists, and optional RFC 6638 scheduling (when Instance SMTP is configured) without redesigning storage or DAV URLs.
