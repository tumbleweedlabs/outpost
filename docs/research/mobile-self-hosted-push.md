# Research: Self-Hosted Mobile Push Delivery (APNs, FCM, Zero-Content Relays, and UnifiedPush)

**Tracking issue:** [#977](https://github.com/tumbleweedlabs/outpost/issues/977) (parent map [#975](https://github.com/tumbleweedlabs/outpost/issues/975); feeds design ticket [#984](https://github.com/tumbleweedlabs/outpost/issues/984))
**Status:** Complete (primary-source research)

---

## Executive Summary

1. **Recommended delivery model:** A **stateless Outpost-hosted zero-content push relay** is the right default architecture for official App Store and Play Store builds, paired with:
   - An Admin **push-off toggle** (matching [ADR-0026](../adr/0026-web-push-notifications.md)),
   - An open-source relay + configurable relay endpoint for operators who self-build the app with **bring-your-own APNs/FCM keys**, and
   - Optional **Android UnifiedPush** support as a later/parallel transport for de-Googled Android users (reusing Outpost's existing RFC 8030 / RFC 8291 / RFC 8292 Web Push stack).
2. **Why a relay is unavoidable for official store binaries:** Apple APNs binds push authentication (`.p8` Team/Topic signing key) to the Apple Developer Team owning the app's Bundle ID, and Google FCM HTTP v1 binds delivery to the Firebase project service account linked to the app's Android package name (`google-services.json`). Distributing those credentials inside self-hosted Outpost `Instance` binaries would let any operator push to every user of the official Outpost app.
3. **Zero-content hydration works cleanly on both platforms — with four non-obvious constraints #984 must design around:**
   - **iOS Notification Service Extension (NSE):** 30-second hard runtime cap, ~24 MB Jetsam RAM ceiling (must be pure Swift, never boot Hermes/React Native), shared App Group Keychain with `kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`, cross-process file locking (`flock` / `NSFileCoordinator`) to avoid tripping Outpost's 20-second OAuth refresh-token reuse revocation, and **inability to silently drop a notification** without Apple's restricted `com.apple.developer.usernotifications.filtering` entitlement.
   - **APNs `apns-collapse-id` 64-byte limit:** Outpost's existing `outpost-calendar-<evt>-<occ>` tag (`58 + len(occ)` bytes, i.e., 68–122 bytes) **exceeds APNs's 64-byte `apns-collapse-id` cap** (`400 BadCollapseId`) and must be deterministically shortened/hashed for the APNs header while keeping the canonical `outpost-*` tag in `userInfo`.
   - **Android FCM deprioritization:** Google evaluates a rolling 7-day window per app install and **deprioritizes** future `HIGH`-priority data messages to `NORMAL` (deferred in Doze) if `HIGH`-priority messages routinely fail to show a user-visible notification. Silent cross-device cancel/dismiss messages **must** use `android.priority: "NORMAL"`.
   - **Expo Continuous Native Generation (CNG) without EAS:** Both an iOS NSE (`@bacons/apple-targets` `notification-service` target) and a custom native Kotlin `FirebaseMessagingService` (overriding `expo-notifications`'s `priority="-1"` `ExpoFirebaseMessagingService`) work cleanly under `npx expo prebuild` and build locally with Xcode (`xcodebuild`) and Gradle (`./gradlew bundleRelease`) without EAS Build.

---

## 1. Existing Outpost Foundation

Outpost's Web Push design ([docs/adr/0026-web-push-notifications.md](../adr/0026-web-push-notifications.md)) already establishes the exact privacy boundary and hydration API mobile push should preserve:

- **Strict zero-content push payload:** `webpush.Payload` (`internal/webpush/service.go:75-111`) allows only `{type, id, occurrence?}` where `type` is one of `mail`, `mail_followup`, `calendar_reminder`, or `task_reminder`, and `id` is validated against canonical 40-byte type-prefixed UUIDv7 IDs (`msg_`, `mfu_`, `evt_`, `tsk_`, generated in `internal/id/id.go:169-178`). No sender, subject, snippet, or event title ever leaves the `Instance` over a push service.
- **Hydration endpoint already accepts OAuth Bearer auth:** `GET /api/v1/push/notifications/{id}` (`internal/httpapi/webpush.go:190-214`) is registered with `accountOperation` -> `httpx.AuthenticatedOperation` (`internal/httpapi/accounts.go:16-18`, `internal/httpx/huma.go:79-89`), which accepts both browser sessions and OAuth Bearer tokens. It already returns `PushNotificationDetail` (`internal/httpapi/webpush.go:71-82`) containing `title`, `body`, `url`, `target_id`, `tag`, `user_id`, and `resolved`.
- **Browser subscription endpoint is session-only:** `POST /api/v1/push/subscriptions` explicitly requires `authctx.AuthKindSession` (`internal/httpapi/webpush.go:127,134-136`) and validates endpoints against a strict allowlist of browser push service hosts (`internal/webpush/allowlist.go:22-34`). Mobile device registration therefore requires additive OAuth-authenticated endpoints tied to `oauth_family` (scoped for #984).
- **Durable delivery & burst control:** `internal/webpush/service.go:45-50,512-608` queues delivery via `jobs.PoolIO` (`MaxAttempts: 5`, `MaxMailPushesPerBatch: 3`), removes dead subscriptions on `404`/`410`, retries `429`/`5xx`, and blocks redirects (`internal/webpush/service.go:753-796`).
- **OAuth token lifecycle:** `internal/auth/oauth.go:39,44,717-751,793-811` issues **15-minute** access tokens (`accessLifetime = 15 * time.Minute`) and single-use rotating refresh tokens with a **20-second** encrypted retry grace window (`refreshGrace = 20 * time.Second`, `RetryEnvelope`). Reusing a rotated refresh token *after* 20 seconds revokes the **entire** `oauth_family` (`DeleteOAuthFamily`, audit action `auth.oauth_refresh_reused`).
- **Badge semantics:** [ADR-0008](../adr/0008-web-ui-shell-navigation-and-design-system.md) and `internal/settings/preferences.go:36` define a Workspace-wide `badge_mode` (`dot` default, `count`, or `off`).

---

## 2. Self-Hosted Push Architecture Comparison

### 2.1 Why Self-Hosted Instances Cannot Push Directly to Official Store Binaries

Both mobile operating systems enforce centralized, developer-authenticated push gateways:

- **Apple Push Notification service (APNs):** Token-based authentication uses an ES256 JWT signed by a `.p8` private key created in the Apple Developer account, paired with `apns-topic` set to the app's Bundle ID (either a team-scoped key valid for all topics in the Developer Team, or a topic-specific key bound to specific Bundle IDs) ([Apple: Establishing a token-based connection to APNs](https://developer.apple.com/documentation/usernotifications/establishing-a-token-based-connection-to-apns), [Apple: Sending notification requests to APNs](https://developer.apple.com/documentation/usernotifications/sending-notification-requests-to-apns)). Legacy `.p12` certificates are likewise bound to the Bundle ID and Developer Team.
- **Firebase Cloud Messaging (FCM) HTTP v1:** Requests to `POST https://fcm.googleapis.com/v1/projects/{project_id}/messages:send` require an OAuth 2.0 access token minted by a Google Cloud service account authorized for that Firebase project ([Firebase: Authorize send requests](https://firebase.google.com/docs/cloud-messaging/auth-server), [FCM HTTP v1 `projects.messages`](https://firebase.google.com/docs/reference/fcm/rest/v1/projects.messages)). The official Android binary embeds that Firebase project's `google-services.json` and receives FCM registration tokens scoped to that project.

Shipping the Outpost `.p8` key or Firebase service account inside the open-source server binary is impossible: anyone could extract the secret and send spam or spoofed notifications to every Outpost mobile user globally (as documented explicitly by [Nextcloud `push-v2.md`](https://github.com/nextcloud/notifications/blob/master/docs/push-v2.md) and [Zulip's Mobile Push Notification Service docs](https://zulip.readthedocs.io/en/latest/production/mobile-push-notifications.html)).

### 2.2 Precedent Audit: How Self-Hosted Projects Solve Mobile Push

| Project | Relay Model | Payload Privacy Model | Rate Limiting & Abuse Controls | Self-Host / Bypass Path | Primary Source |
|---|---|---|---|---|---|
| **Home Assistant** | Official hosted relay (`mobile-apps-fcm-push` on GCP + Firebase Hosting) forwarding to FCM/APNs | Relay stores no notification content, only routing token + daily counter; **content transits in plaintext** unless omitted by user | **500 pushes/day/device** (resets 00:00 UTC) tracked in Valkey/Redis or Firestore; returns `429`; Critical Alerts & Notification Commands exempt | Open-source Node/Docker relay + build custom app with own Firebase project; Android also supports LAN-only `Local Push` WebSocket | [home-assistant/mobile-apps-fcm-push](https://github.com/home-assistant/mobile-apps-fcm-push), [HA Privacy & Rate Limiting](https://companion.home-assistant.io/docs/notifications/notification-details/), [HA Local Push](https://companion.home-assistant.io/docs/notifications/notification-local/) |
| **Nextcloud** | Official hosted proxy (`push-notifications.nextcloud.com`) holding Apple/Google creds | **Client RSA-2048 E2EE** (`push-v2`): server encrypts payload with `devicePublicKey`, signs with `userPrivateKey`, sends with `SHA-512(pushToken)` (`pushTokenHash`); proxy verifies signature and maps hash → raw token | Proxy requires client registration handshake (`deviceIdentifier` + `userPublicKey`); separates token from instance user | Build custom mobile app + self-host `nextcloud/push` proxy | [nextcloud/notifications `docs/push-v2.md`](https://github.com/nextcloud/notifications/blob/master/docs/push-v2.md) |
| **Mattermost** | Official HPNS (`global.push.mattermost.com`, paid) / TPNS (`push-test.mattermost.com`, test); open-source Go `mattermost-push-proxy` (MPNS) | Supports **`IDLoaded` (ID-only) mode**: sends only `ack_id` / `post_id` + `mutable-content: 1` + generic fallback alert; mobile NSE / Android service fetches real content from Mattermost server | HPNS enforces enterprise subscription/org auth; MPNS returns APNs/FCM invalid-token removals cleanly | Self-host Go `mattermost-push-proxy` + compile own mobile apps with own APNs/FCM keys | [Mattermost HPNS](https://docs.mattermost.com/deploy/mobile-hpns.html), [mattermost-push-proxy `apple_notification_server.go`](https://github.com/mattermost/mattermost-push-proxy/blob/master/server/apple_notification_server.go), [Mattermost Push Service Guide](https://developers.mattermost.com/contribute/mobile/push-notifications/service/) |
| **Matrix (Sygnal)** | Stateless Push Gateway (`_matrix/push/v1/notify`) run by app publisher (e.g., Element runs Sygnal for Element iOS/Android) | **`event_id_only` format**: homeserver sends only `event_id`, `room_id`, `counts`, `devices`; gateway emits minimal wakeup; app fetches & decrypts from homeserver | Gateway validates `app_id` and returns `rejected` pushkeys so homeservers prune stale tokens | Self-host `element-hq/sygnal` with custom app build, OR use **UnifiedPush** on Android (Element Android) | [Matrix Push Gateway API](https://spec.matrix.org/latest/push-gateway-api/), [element-hq/sygnal](https://github.com/element-hq/sygnal) |
| **Zulip** | Centralized Push Notification Bouncer (`push.zulipchat.com`) | **E2EE mobile push** (Zulip Server 12.0+): message text, sender, channel, and topic are encrypted server-to-device before reaching bouncer/APNs/FCM | Requires server registration (`ZULIP_SERVICE_PUSH_NOTIFICATIONS` + admin email) and tiered usage/billing enforcement | Self-build mobile apps + run own bouncer | [Zulip Mobile Push Notification Service](https://zulip.readthedocs.io/en/latest/production/mobile-push-notifications.html) |
| **Immich** | **No native mobile push relay** | Ships SMTP email notifications and in-app web/API notifications only | N/A | Users wire community scripts / webhooks / `ntfy` / Pushover externally | [immich-app/immich `email-notification.mdx`](https://github.com/immich-app/immich/blob/main/docs/docs/administration/email-notification.mdx) |

**Key takeaway from precedents:** Mattermost's `IDLoaded` mode and Matrix Sygnal's `event_id_only` mode are the closest matches to Outpost's `ADR-0026` zero-content architecture. Compared to Nextcloud/Zulip's E2EE-payload-in-push model:
- Outpost's **fetch-on-receipt** model already has `GET /api/v1/push/notifications/{id}` implemented (`internal/httpapi/webpush.go:190-214`), requires zero per-device RSA key management on the server, never puts even encrypted message content onto Apple/Google/relay servers (`ADR-0026` explicitly chose fetch-on-receipt over RFC 8291 content-in-payload for this exact reason: *"keeps the content off third-party infrastructure entirely and lets an expired session fall back cleanly"*), and automatically reflects the *current* `resolved` state at delivery time.
- The single tradeoff vs E2EE-in-push is that the phone must be able to reach the Outpost `Instance` at notification arrival time (e.g., if the `Instance` is behind a VPN that is disconnected, the user sees the generic fallback `"New mail — Open Outpost to view."`). That matches Outpost's existing Web Push behavior (`web/public/sw.js:85-93`).

### 2.3 Comparing All Four Viable Models for Outpost

| Model | Works w/ Official App Store & Play Store? | iOS Support | Android Support | Privacy (Zero-Content) | Operational Burden | Latency & Reliability | Verdict for Outpost |
|---|---|---|---|---|---|---|---|
| **1. Stateless Outpost-hosted zero-content relay** | **Yes** | Full (APNs + NSE) | Full (FCM HTTP v1) | Strong: relay sees only device push token + `{type, id, occurrence?}` (no content, no Outpost URL, no user identity) | Very low: single tiny stateless Go binary (or edge worker) + in-memory/Redis rate-limit counters; APNs & FCM are free | Sub-second; wakes Doze & locked iOS reliably | **Primary default** (matches HA, Mattermost, Sygnal, Nextcloud) |
| **2. Bring-your-own-keys / self-built app** | **No** (requires compiling & signing own iOS/Android binary) | Full (requires $99/yr Apple Developer account) | Full (requires own Firebase project) | Maximum: zero Outpost-operated infrastructure | High for user (Xcode/Gradle builds, Apple Developer cert renewal, self-hosting relay or direct credentials) | Sub-second | **Supported escape hatch** via open-source relay + configurable relay URL / direct APNs+FCM config |
| **3. UnifiedPush** | **Yes on Android** (via F-Droid/Play Store with UnifiedPush connector) | **No** (blocked by iOS OS background limits) | Full (de-Googled Android, ntfy, Sunup, NextPush) | Strong: user picks push server (or self-hosts `ntfy`); RFC 8291 encrypted | None for Outpost; **SSRF risk** if arbitrary endpoints allowed without `outbound.Policy` / Admin opt-in | Sub-second (distributor maintains persistent socket) | **Optional Android-only transport** (Phase 2 / power-user opt-in); cannot replace APNs/FCM |
| **4. Push-off / Background fetch fallback** | **Yes** | Poor (`BGAppRefreshTask`: hours of delay, suppressed in Low Power Mode) | Poor (`WorkManager`: >=15 min minimum, deferred in Doze) | Maximum (zero third-party push contact) | Zero | 15 min – several hours; unusable for timely reminders or mail | **Required fallback** when Admin turns push off (mirrors `ADR-0026`) |

### 2.4 Deep Dive: Stateless Outpost-Hosted Zero-Content Relay

**Operational footprint & cost:**
- **APNs and FCM are free** to send through; Google and Apple charge nothing per message.
- **Stateless by design:** Unlike Nextcloud's stateful proxy (which maps `pushTokenHash -> rawToken` in a DB), an Outpost relay does **not** need a persistent user or device database. Each Outpost `Instance` already stores its own users' encrypted push tokens in SQLite (`internal/webpush/service.go:391-440`). On each event, the `Instance` POSTs `{platform, token, payload: {type, id, occurrence?}, collapse_key?, badge?, op?}` to the relay; the relay translates that into an APNs HTTP/2 POST or FCM HTTP v1 POST, returns the upstream status (`200`, `410 Unregistered`, `429`, `5xx`), and discards the request from memory.
- **Tiny infrastructure cost:** A single small Go service (e.g., 2 stateless replicas behind TLS, holding `.p8` + Firebase service account in memory, keeping persistent HTTP/2 pools to `api.push.apple.com` and `fcm.googleapis.com`) easily handles thousands of notifications/second on <256 MB RAM (~$10–$20/month). No PII database to back up, encrypt, or breach.

**Privacy properties:**
- The relay **never** receives sender names, email subjects, message bodies, calendar titles, task titles, user emails, or even the `Instance`'s public URL (the mobile app already knows its own `Instance` URL).
- Strict schema validation on the relay enforces zero-content at the wire boundary: reject any request containing unknown keys or any field outside `{op, type, id, occurrence, collapse_id, badge}` (with regex validation matching `^[a-z]{3}_[0-9a-f-]{36}$` for `id`). Even a buggy or modified `Instance` cannot accidentally leak content through the official relay.
- What the relay *does* observe: source `Instance` IP, destination APNs/FCM device token, timestamp, and event category (`mail` / `calendar_reminder` / etc.). Logs should omit device tokens and resource IDs (emit only aggregate counters/status codes).

**Abuse prevention & rate limiting:**
- **Per-device-token rate limit** (following Home Assistant's proven model of 500 pushes/day/device in [HA Privacy & Rate Limiting](https://companion.home-assistant.io/docs/notifications/notification-details/)): enforce both burst (e.g., 30/min per token) and daily (e.g., 500–1000/day per token) limits keyed by `SHA-256(token)` in an in-memory/Valkey TTL counter, returning HTTP `429` with `Retry-After`.
- **Per-source-IP / per-Instance rate limit** to stop a compromised server from flooding the relay.
- **Invalid-token propagation:** When APNs returns `410 Unregistered` / `400 BadDeviceToken` ([Apple: Handling notification responses from APNs](https://developer.apple.com/documentation/usernotifications/handling-notification-responses-from-apns)) or FCM returns `404 UNREGISTERED` / `400 INVALID_ARGUMENT`, the relay returns HTTP `410 Gone` so the `Instance`'s `PoolIO` worker immediately deletes the dead device token (matching `internal/webpush/service.go:764-770`).
- **Optional relay-token proof (anti-spoofing):** Without registration, anyone who obtains a device's raw APNs/FCM token could ask the relay to ping it. Because payloads are zero-content, an attacker can only cause a wakeup (and the device verifies with its own `Instance`), which is low-impact — but to prevent nuisance spam if a token leaks, either the mobile app can register with the relay once to obtain a per-device `relay_secret` (making the relay minimally stateful) OR keep it strictly stateless and rely on per-token rate limits + `Instance`-side encryption of tokens at rest. (Home Assistant and Matrix Sygnal both operate without per-instance pre-registration; Zulip requires instance registration.)

**Failure modes & graceful degradation:**
- If the relay is unreachable or returns `5xx`/`429`, the `Instance`'s durable `PoolIO` queue retries with backoff (`defaultMaxAttempts = 5`, matching `internal/webpush/service.go:45,771-772`) and drops the job cleanly on permanent failure without affecting mail/calendar/tasks or SSE/Web Push delivery.
- If an Admin turns off mobile push (or runs air-gapped), zero outbound relay requests are made.

### 2.5 Deep Dive: UnifiedPush (Android) & Why It Cannot Replace APNs on iOS

- **How UnifiedPush works:** A user installs a **Distributor** app (e.g., `ntfy`, Mozilla `Sunup`, `NextPush`) that maintains one shared persistent connection to a push server. The Outpost Android app (acting as a **Connector**) sends the Android broadcast intent `org.unifiedpush.android.distributor.REGISTER` and receives `NEW_ENDPOINT` containing a standard **Web Push (RFC 8030)** HTTPS URL plus **RFC 8291** (`aes128gcm`) encryption keys ([UnifiedPush Android Spec](https://unifiedpush.org/developers/spec/android/), [UnifiedPush Developer Intro](https://unifiedpush.org/developers/intro/), [RFC 8030](https://www.rfc-editor.org/rfc/rfc8030), [RFC 8291](https://www.rfc-editor.org/rfc/rfc8291)).
- **Natural fit with Outpost's existing Go code:** Outpost *already* implements RFC 8030 + RFC 8291 (`aes128gcm`) + RFC 8292 (VAPID) in `internal/webpush/crypto.go` and `internal/webpush/service.go:711-740`!
- **SSRF tension with `ADR-0026`:** `internal/webpush/allowlist.go:22-34` strictly restricts outbound Web Push to 5 hardcoded browser push domains (`fcm.googleapis.com`, `updates.push.services.mozilla.com`, `web.push.apple.com`, etc.) so a malicious subscription cannot trigger SSRF. UnifiedPush endpoints can be *any* public or self-hosted `ntfy` domain. If Outpost adds UnifiedPush support, it **must not** relax the default browser allowlist silently; it should require either an Admin-configured `unifiedpush_allowed_hosts` list or explicit Admin opt-in gated by `internal/outbound/provider.go` (which blocks private/LAN/link-local/metadata IPs and redirects).
- **Why UnifiedPush cannot work natively on iOS:** Apple does not permit third-party apps to run persistent background network daemons or sockets; suspended apps are frozen by iOS within seconds. As the [UnifiedPush FAQ](https://unifiedpush.org/users/faq/) explicitly states: *"iOS doesn't support running services in the background, so running a UnifiedPush distributor won't be possible without jailbreaking or Apple's approval for the foreseeable future."* Even `ntfy` on iOS relies on APNs (via an `ntfy.sh` APNs poll/relay) to wake the app.

### 2.6 Deep Dive: Push-Off / Background Fetch Fallback

When an Admin disables mobile push (or on an air-gapped LAN without a relay), the OS background fetch APIs are strictly opportunistic and cannot substitute for push:

- **iOS (`BGAppRefreshTask`):** Requires the `fetch` background mode; tasks receive ~30 seconds of runtime ([Apple: `BGAppRefreshTask`](https://developer.apple.com/documentation/backgroundtasks/bgapprefreshtask)). Critically, `earliestBeginDate` is only a *lower bound* — iOS schedules execution based on user launch habits, battery level, thermal state, and Low Power Mode (which suppresses background refresh entirely). Real-world intervals range from 30 minutes to many hours, and tasks stop running if the user force-quits the app.
- **Android (`WorkManager`):** `PeriodicWorkRequest.MIN_PERIODIC_INTERVAL_MILLIS` enforces a hard **15-minute minimum** repeat interval ([Android: `PeriodicWorkRequest`](https://developer.android.com/reference/androidx/work/PeriodicWorkRequest)). During Doze mode and restrictive App Standby buckets, periodic jobs are deferred to OS maintenance windows (which back off up to hours when the phone is stationary and screen-off) ([Android: Optimize for Doze and App Standby](https://developer.android.com/training/monitoring-device-state/doze-standby)).

---

## 3. Zero-Content Notification Hydration on iOS and Android

### 3.1 iOS: `UNNotificationServiceExtension` (NSE)

#### APNs Payload Contract for NSE Invocation

Apple's documentation for [`UNNotificationServiceExtension`](https://developer.apple.com/documentation/usernotifications/unnotificationserviceextension) and [Modifying Content in Newly Delivered Notifications](https://developer.apple.com/documentation/usernotifications/modifying-content-in-newly-delivered-notifications) specifies that iOS **only** launches the NSE when:
1. `apns-push-type` is `alert` (`apns-priority: 10`),
2. The `aps` dictionary contains an `alert` payload (used as the fallback if the NSE times out or fails) **and** `"mutable-content": 1`, and
3. The user has alerts enabled for the app.

> *"You can't modify silent notifications or those that only play a sound or badge the app's icon."* — [Apple `UNNotificationServiceExtension`](https://developer.apple.com/documentation/usernotifications/unnotificationserviceextension)

Example zero-content APNs payload (well under the [4 KB / 4096-byte APNs limit](https://developer.apple.com/documentation/usernotifications/generating-a-remote-notification)):

```json
{
  "aps": {
    "alert": {
      "title": "New notification",
      "body": "Open Outpost to view."
    },
    "mutable-content": 1,
    "sound": "default"
  },
  "outpost": {
    "type": "mail",
    "id": "msg_0196a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b"
  }
}
```
*(Fallback `title` can optionally be coarse-grained by `type` — `"New mail"`, `"Follow-up reminder"`, `"Calendar reminder"`, `"Task reminder"` — matching `web/public/sw.js:48-54`, while still carrying zero user content.)*

#### Exact iOS NSE Constraints

| Constraint | Primary-Source Behavior | Design Implication for Outpost (#984) |
|---|---|---|
| **30-second execution limit** | `didReceive(_:withContentHandler:)` has *"no more than 30 seconds"* before `serviceExtensionTimeWillExpire()` fires; if unfinished, iOS delivers the original fallback alert ([Apple: `didReceive(_:withContentHandler:)`](https://developer.apple.com/documentation/usernotifications/unnotificationserviceextension/didreceive(_:withcontenthandler:)), [`serviceExtensionTimeWillExpire()`](https://developer.apple.com/documentation/usernotifications/unnotificationserviceextension/serviceextensiontimewillexpire())). | Set aggressive `URLSession` timeouts (e.g., 6s for token refresh + 8s for `GET /api/v1/push/notifications/{id}`) so `contentHandler` always completes cleanly with either hydrated content or the generic fallback well before 30s. |
| **~24 MB memory cap** | iOS Jetsam terminates Notification Service Extensions that exceed ~24 MB RAM (`EXC_RESOURCE RESOURCE_TYPE_MEMORY`). | Implement the NSE in **pure lightweight Swift** (`URLSession` + `Security.framework`). **Never** initialize React Native / Hermes / Expo JS inside the NSE. |
| **Cannot suppress alerts without restricted entitlement** | *"You may also modify the alert text as long as you don't remove it. If the content object doesn't contain any alert text, the system ignores your modifications and delivers the original notification content"* ([Apple: `didReceive(_:withContentHandler:)`](https://developer.apple.com/documentation/usernotifications/unnotificationserviceextension/didreceive(_:withcontenthandler:))). Suppressing an alert by passing an empty `UNNotificationContent()` requires Apple's restricted **`com.apple.developer.usernotifications.filtering`** entitlement, which must be separately requested and approved by Apple ([Apple: Notification Service Extension Filtering Entitlement](https://developer.apple.com/documentation/bundleresources/entitlements/com.apple.developer.usernotifications.filtering)). | Do **not** depend on silent NSE suppression for `resolved: true` unless Apple grants the filtering entitlement. Mitigate by: (a) checking unresolved state on the server immediately before dispatch, (b) updating badge + calling `removeDeliveredNotifications` on app open, and (c) applying for the filtering entitlement as an enhancement if eligible. |
| **Locked-device Keychain access** | Notifications routinely arrive while the iPhone is locked. Default `kSecAttrAccessibleWhenUnlocked` fails in background extensions ([Apple: `kSecAttrAccessibleAfterFirstUnlock`](https://developer.apple.com/documentation/security/ksecattraccessibleafterfirstunlock)). | Store mobile OAuth credentials in a **Keychain Access Group** (`$(AppIdentifierPrefix)com.tumbleweedlabs.outpost.shared`) shared by both targets, with `kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly` ([Apple: Sharing access to Keychain items](https://developer.apple.com/documentation/security/sharing-access-to-keychain-items-among-a-collection-of-apps)). In Expo JS, `expo-secure-store` supports both `accessGroup` and `keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY` ([Expo SecureStore docs](https://docs.expo.dev/versions/latest/sdk/securestore/)). |
| **App Group container** | Keychain shares secrets, while an **App Group** (`group.com.tumbleweedlabs.outpost`) provides a shared filesystem directory (`containerURL(forSecurityApplicationGroupIdentifier:)`) for non-secret config (`instance_url`, `client_id`) and cross-process lock files. | Enable both **App Groups** and **Keychain Sharing** entitlements on the main app target and the NSE target. |

#### Preventing OAuth Refresh-Token Rotation Races (Main App vs. NSE)

Outpost's OAuth implementation (`internal/auth/oauth.go`) has two properties that directly govern NSE hydration:
1. Access tokens expire every **15 minutes** (`accessLifetime = 15 * time.Minute`, `internal/auth/oauth.go:39`). When a phone sleeps for >15 minutes, the **NSE** will frequently be the process that observes an expired access token and must call `POST /api/v1/oauth/token` (`grant_type=refresh_token`).
2. Refresh tokens rotate on every use with a **20-second retry grace window** (`refreshGrace = 20 * time.Second`, `internal/auth/oauth.go:44,717-742`): a concurrent refresh presenting the just-rotated token within 20 seconds decrypts `RetryEnvelope` and returns the **identical** replacement `{access_token, refresh_token}` pair. However, presenting a rotated refresh token **after 20 seconds** triggers reuse detection and **deletes the entire `oauth_family`**, logging the mobile device out (`internal/auth/oauth.go:743-750,825-828`).

**Failure mode without coordination:**
- At `t = 00:00`, phone is locked. A push arrives; NSE refreshes `R1 -> R2` and saves `R2` to Keychain.
- At `t = 05:00` (> 20s later!), the user wakes the main app, which still holds `R1` in JS memory from before suspension. The main app attempts to refresh with `R1` → Outpost revokes the entire `oauth_family` and forces a full re-login!
- Or: Main app and NSE both read `R1` at `t = 00:00`; NSE refreshes `R1 -> R2` and writes `R2`; a delayed main-app write commits an older state, causing the next refresh at `t = 15:00` to present `R1` and revoke the family.

**Race-safe cross-process token protocol (recommended for #984):**
1. **Single atomic Keychain item:** Store `{access_token, access_expires_at, refresh_token, instance_url, client_id}` as one JSON payload under a single Keychain key in the shared access group (never split `access_token` and `refresh_token` across separate Keychain writes).
2. **No stale in-memory refresh token:** Neither JS nor Swift caches `refresh_token` across requests for refresh use. Always read the authoritative Keychain record right before refreshing.
3. **Cross-process lock around refresh (double-checked locking):** Use POSIX `flock` on a dedicated lockfile inside the shared App Group container (e.g., `<AppGroup>/oauth-refresh.lock`, or `NSFileCoordinator` per [Apple: `NSFileCoordinator`](https://developer.apple.com/documentation/foundation/nsfilecoordinator)):
   - Acquire exclusive lock (with bounded timeout, e.g., 5s inside NSE).
   - Re-read the shared Keychain item *inside* the lock.
   - If `access_expires_at` is now valid (e.g., >30s remaining) or `refresh_token != staleRefreshToken`, **skip** the network call and return the freshly rotated token written by the other process.
   - Otherwise, call `POST /api/v1/oauth/token`, write the new atomic JSON blob back to the shared Keychain, and release the lock.
4. **Belt-and-suspenders from Outpost's 20s `refreshGrace`:** Even if a lock timeout or transient race occurs within 20 seconds, Outpost's `RetryEnvelope` (`internal/auth/oauth.go:722-742`) returns the *exact same* replacement token pair to both processes instead of revoking the family.
5. **Alternative worth weighing in #984:** Outpost could optionally issue a **dedicated narrow-scope non-rotating or separate-family credential** (or separate OAuth client/grant) for push hydration — *however*, sharing the single mobile `oauth_family` with the cross-process lock above keeps revocation unified (one logout / device revoke kills both app and NSE immediately) and requires **zero** changes to `internal/auth/oauth.go`.

### 3.2 Android: High-Priority FCM Data-Only Wakeups & Doze Mode

#### Delivery Mechanics

- Sending an FCM HTTP v1 **data-only** message (omitting the `notification` object) with `"android": { "priority": "HIGH" }` wakes the device from **Doze mode**, opens a temporary network window, and delivers the payload directly to `FirebaseMessagingService.onMessageReceived()` even when the app is backgrounded or swiped from Recents ([FCM HTTP v1 `projects.messages`](https://firebase.google.com/docs/reference/fcm/rest/v1/projects.messages), [Firebase: Set and manage Android message priority](https://firebase.google.com/docs/cloud-messaging/android/message-priority), [Android: Doze and App Standby](https://developer.android.com/training/monitoring-device-state/doze-standby)).
- Note: If the user explicitly taps **"Force Stop"** in Android System Settings, Android blocks all broadcasts and FCM wakeups until the user manually launches the app again (standard OS security rule across all Android apps).

Example zero-content FCM HTTP v1 request built by the Outpost relay:

```json
{
  "message": {
    "token": "<fcm_registration_token>",
    "android": {
      "priority": "HIGH",
      "ttl": "86400s"
    },
    "data": {
      "op": "notify",
      "type": "mail",
      "id": "msg_0196a1b2-c3d4-7e5f-8a9b-0c1d2e3f4a5b"
    }
  }
}
```

#### Critical Constraint: FCM High-Priority Deprioritization

Per [Firebase: Set and manage Android message priority](https://firebase.google.com/docs/cloud-messaging/android/message-priority):

> *"High priority messages on Android are meant for time sensitive, user visible content, and should result in user-facing notifications. If FCM detects a pattern in which messages don't result in user-facing notifications, your messages may be deprioritized to normal priority or delegated for handling by Google Play services. FCM uses 7 days of message behavior when determining whether to deprioritize or proxy messages; it makes this determination independently for every instance of your application."*

**Direct design rules for Outpost (#984):**
1. **`android.priority: "HIGH"` ONLY for user-visible alerts** (`op: "notify"` for `mail`, `mail_followup`, `calendar_reminder`, `task_reminder`). On receipt, `onMessageReceived()` hydrates via `GET /api/v1/push/notifications/{id}` (using an in-process mutex around OAuth token refresh in Android Keystore / EncryptedSharedPreferences — Android runs the app and `FirebaseMessagingService` in the same OS process, so there is no cross-process Keychain race like iOS).
   - If hydration succeeds and `resolved == false`: post notification via `NotificationManagerCompat.notify(detail.tag, FIXED_NOTIFICATION_ID, notification)`.
   - If hydration fails (offline, timeout, `5xx`, `401`): post the generic fallback notification (`"New mail — Open Outpost to view."` or `"Sign in to view."`) so the user is still alerted *and* FCM sees a user-visible notification for the `HIGH` wakeup.
   - If `resolved == true`: skip posting (and `cancel(detail.tag, FIXED_NOTIFICATION_ID)` if already shown) — because the Outpost server only pushes newly triggered events, `resolved == true` on initial arrival is rare and won't trigger 7-day deprioritization.
2. **`android.priority: "NORMAL"` for ALL silent operations** (`op: "dismiss"`, badge-only updates). Normal-priority messages never penalize the app's high-priority budget and still deliver promptly whenever the device is awake or enters a Doze maintenance window.
3. **Runtime budget:** Keep `onMessageReceived()` fast (well under 10–20 seconds); `FirebaseMessagingService` executes on a background thread and Android expects prompt completion without needing to spin up the full JS engine.

### 3.3 Cross-Device Dismissal & `ADR-0026` Tag Compatibility

Outpost's canonical notification tags (`internal/httpapi/webpush.go:279,362,430-433,474`, using 40-byte UUIDv7 IDs from `internal/id/id.go:169-178`):

| Event Type | `ADR-0026` Tag Format | Byte Length | Fits APNs 64-byte `apns-collapse-id`? |
|---|---|---|---|
| New mail | `outpost-mail-<msg>` | `13 + 40 = 53 B` | Yes |
| Mail follow-up | `outpost-mail-followup-<mfu>` | `22 + 40 = 62 B` | Yes |
| Task reminder | `outpost-task-<tsk>` | `13 + 40 = 53 B` | Yes |
| Non-recurring calendar | `outpost-calendar-<evt>` | `17 + 40 = 57 B` | Yes |
| **Recurring calendar** | **`outpost-calendar-<evt>-<occ>`** | **`58 + len(occ)` = 68–122 B** | **NO — APNs returns `400 BadCollapseId`!** |

Per [Apple: Sending notification requests to APNs](https://developer.apple.com/documentation/usernotifications/sending-notification-requests-to-apns) and [Handling notification responses from APNs](https://developer.apple.com/documentation/usernotifications/handling-notification-responses-from-apns), `apns-collapse-id` **must not exceed 64 bytes** (`400 BadCollapseId` otherwise).
- **Fix for iOS:** Always store the canonical `outpost-*` tag in `content.userInfo["outpost_tag"]`, and derive the `apns-collapse-id` deterministically when >64 bytes (or uniformly for all tags as e.g. `op_` + 43-char base64url `SHA-256(tag)` = 46 bytes, which is always <=64 bytes and deterministic across server and client!). Note that on iOS, `apns-collapse-id` becomes `UNNotificationRequest.identifier`, enabling direct removal via `removeDeliveredNotifications(withIdentifiers:)` ([Apple: `removeDeliveredNotifications(withIdentifiers:)`](https://developer.apple.com/documentation/usernotifications/unusernotificationcenter/removedeliverednotifications(withidentifiers:))).

#### Cross-Device Dismissal Matrix (iOS vs. Android)

| Mechanism | Android | iOS |
|---|---|---|
| **Exact tag-based silent cancel** | **Reliable:** Send `NORMAL`-priority FCM data message `{op: "dismiss", tag: "outpost-mail-..."}` → `NotificationManager.cancel(tag, FIXED_ID)` ([Android: `NotificationManager`](https://developer.android.com/reference/android/app/NotificationManager)). Must pass *both* `tag` and the fixed `int id` used at `notify()` time. | **Best-effort only:** Silent background push (`apns-push-type: background`, `apns-priority: 5`, `aps: {"content-available": 1}`, no alert/sound/badge) wakes the main app to call `UNUserNotificationCenter.current().removeDeliveredNotifications(withIdentifiers: [collapseId])`. Apple explicitly warns *"don't try to send more than two or three per hour"*, may throttle/coalesce them, and will **not** deliver them if the user force-quit the app or enabled Low Power Mode ([Apple: Pushing background updates to your app](https://developer.apple.com/documentation/usernotifications/pushing-background-updates-to-your-app)). |
| **`apns-collapse-id` replacement** | N/A (Android `notify(tag, id, ...)` replaces in place) | Replaces an existing notification with the same `apns-collapse-id` in-place, **cannot** delete it without showing a new alert (unless granted Apple's restricted filtering entitlement). |
| **Badge-only push** | App updates shortcut/launcher badge or notification count locally when processing data messages | `apns-push-type: alert` with `aps: {"badge": N}` (no `alert`/`sound`) updates the SpringBoard app icon badge reliably without displaying a banner or invoking the NSE ([Apple: Sending notification requests to APNs](https://developer.apple.com/documentation/usernotifications/sending-notification-requests-to-apns)). Honor Outpost's `badge_mode` (`count` → unread integer; `dot` → `1` if unread > 0 else `0`; `off` → `0` / omit). Note: setting `badge: 0` on iOS also clears delivered notifications in Notification Center when unread reaches zero. |
| **App-open / foreground sweep** | On app foreground or SSE reconnect, inspect `NotificationManager.activeNotifications`, check `resolved` / local sync state, and `cancel(tag, FIXED_ID)` stale ones. | **Essential backstop** (matches `ADR-0026` line 17): on app foreground or SSE reconnect, inspect `getDeliveredNotifications()` and call `removeDeliveredNotifications(withIdentifiers:)` for every notification whose `outpost_tag` is now resolved. |

---

## 4. Expo Support: Config Plugins, CNG, and Local Builds Without EAS

### 4.1 Keeping Continuous Native Generation (CNG) Intact

Under Expo's **Continuous Native Generation (CNG)** workflow ([Expo: Continuous Native Generation](https://docs.expo.dev/workflow/continuous-native-generation/), [Expo: Prebuild](https://docs.expo.dev/workflow/prebuild/)), `/ios` and `/android` are gitignored generated artifacts recreated deterministically by `npx expo prebuild` from `app.config.ts` and **Config Plugins** ([Expo: Config Plugins Introduction](https://docs.expo.dev/config-plugins/introduction/)). Outpost does **not** need to eject from CNG to support a native iOS NSE and custom Android `FirebaseMessagingService`.

#### iOS Notification Service Extension in Expo CNG

- **Recommended plugin: `@bacons/apple-targets`** ([github.com/evanbacon/expo-apple-targets](https://github.com/evanbacon/expo-apple-targets), maintained by Expo's Evan Bacon; requires Expo SDK 53+, Xcode 16+, CocoaPods 1.16.2+).
  - Explicitly supports `type: "notification-service"` alongside widgets, share extensions, etc.
  - Swift NSE source files (`NotificationService.swift`, `expo-target.config.js`) live in `/targets/notification-service/` *outside* `/ios`.
  - On `npx expo prebuild -p ios --clean`, the plugin generates the separate Xcode App Extension target, embeds it into the main app target's `Embed Foundation Extensions` phase, configures its `Info.plist`, and wires shared **App Groups** (`com.apple.security.application-groups`) and **Keychain Sharing** (`keychain-access-groups`) entitlements on both targets.
  - Because the NSE has its own bundle identifier (e.g., `<bundle-id>.NotificationService`), Apple requires a **second App ID and provisioning profile** in Apple Developer Portal with matching App Group and Keychain Sharing capabilities.
- **Alternative:** A custom Expo Config Plugin using `@expo/config-plugins` (`withXcodeProject`, `withEntitlementsPlist`, `withDangerousMod` — [Expo: Plugins and Mods](https://docs.expo.dev/config-plugins/plugins-and-mods/)). This works too (and is used by OneSignal/Braze Expo plugins), but `@bacons/apple-targets` avoids hand-maintaining fragile `pbxproj` mutations across Xcode upgrades.

#### Android Custom `FirebaseMessagingService` in Expo CNG

- **`expo-notifications` intentionally yields to custom services:** In `expo-notifications`'s own manifest ([`packages/expo-notifications/android/src/main/AndroidManifest.xml`](https://github.com/expo/expo/blob/main/packages/expo-notifications/android/src/main/AndroidManifest.xml)), `ExpoFirebaseMessagingService` declares `android:priority="-1"` on its `com.google.firebase.MESSAGING_EVENT` intent filter.
- **How to wire a native Kotlin hydration service under CNG:**
  - Create a local Expo Module (or Config Plugin using `withAndroidManifest` + `withDangerousMod`) that adds a Kotlin `OutpostFirebaseMessagingService : FirebaseMessagingService()` registered in `AndroidManifest.xml` with default priority (`0`, which outranks `-1`).
  - Handle Outpost zero-content `data` messages (`op: "notify"` / `"dismiss"`) natively in Kotlin (`OkHttp`/`HttpURLConnection` + Android Keystore + `NotificationManagerCompat`), optionally forwarding any non-Outpost messages to `FirebaseMessagingDelegate` if `expo-notifications` is still installed for permissions/token retrieval.
  - **Why native Kotlin over `expo-notifications`'s JS `registerTaskAsync`:** While `expo-notifications` + `expo-task-manager` offer [`Notifications.registerTaskAsync`](https://docs.expo.dev/versions/latest/sdk/notifications/) for headless JS background tasks, booting the React Native/Hermes runtime on every incoming push is significantly heavier on RAM, battery, and cold-start latency than a ~150-line native Kotlin service — and native Kotlin gives direct access to `NotificationManager.cancel(tag, id)` and exact tag matching without JS runtime startup failures.

### 4.2 Local Xcode and Android Studio / Gradle Builds Without EAS

EAS Build is **completely optional** ([Expo: Local app development](https://docs.expo.dev/guides/local-app-development/), [Expo: Continuous Native Generation](https://docs.expo.dev/workflow/continuous-native-generation/)). All CNG plugins run locally via Expo CLI:

1. **Materialize native projects locally:**
   ```bash
   npx expo prebuild --clean
   ```
   This runs `expo-notifications`, `@bacons/apple-targets`, and any custom Android FCM config plugin locally, producing ready-to-build `/ios` and `/android` directories.
2. **iOS local build & signing (macOS + Xcode):**
   - Development: `npx expo run:ios --device` (runs `prebuild`, `pod install`, and compiles locally via Xcode).
   - Production / Archive: Open `ios/*.xcworkspace` in Xcode (or run `xcodebuild archive` + `xcodebuild -exportArchive` in CI / Fastlane) with two local provisioning profiles — one for `<bundle-id>` (main app) and one for `<bundle-id>.NotificationService` (NSE) — both signed by the Apple Developer Team and sharing the same App Group + Keychain Access Group.
3. **Android local build & signing (Gradle / Android Studio):**
   - Place `google-services.json` (configured via `android.googleServicesFile` in `app.config.ts`) and configure local release signing (`MYAPP_UPLOAD_STORE_FILE` / Gradle `signingConfigs`).
   - Development: `npx expo run:android` (or `--variant release` to test release FCM behavior).
   - Production: `cd android && ./gradlew bundleRelease` (`.aab` for Play Store) or `./gradlew assembleRelease` (`.apk` for direct / F-Droid / BYO distribution).

---

## 5. Summary of Key Facts for #984 (Design Ticket)

1. **Adopt a stateless Outpost-hosted zero-content push relay as the canonical default**, enforcing a strict wire schema (`{op, type, id, occurrence?, collapse_id?, badge?}` only — no content, no `Instance` URL) with per-device-token rate limits (e.g., 500/day + burst) and `410` dead-token propagation. Open-source the relay and make the relay URL configurable (`[push]`) so self-builders can bring their own APNs `.p8` / FCM service account, and preserve the Admin push-off toggle (`ADR-0026`).
2. **Treat UnifiedPush as an optional Android-only follow-on transport**, never a primary cross-platform solution (impossible on iOS without jailbreaking/Apple policy change). Gate UnifiedPush endpoints with Admin opt-in + `internal/outbound` SSRF protection rather than weakening `internal/webpush/allowlist.go`.
3. **Reuse `GET /api/v1/push/notifications/{id}` directly** — it already accepts OAuth Bearer tokens and returns `title`, `body`, `url`, `tag`, and `resolved`. Add separate OAuth-authenticated mobile device push registration endpoints tied to `oauth_family` so logout/revocation deletes push tokens automatically.
4. **Build iOS NSE in pure Swift (via `@bacons/apple-targets`) with a cross-process refresh lock:** <24 MB RAM, <30s timeout (target <=15s HTTP budget), shared Keychain access group with `kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`, atomic token JSON blob, and `flock`/`NSFileCoordinator` double-checked locking around `/api/v1/oauth/token` so NSE + main app never trigger Outpost's >20s refresh-token reuse family revocation (`internal/auth/oauth.go:717-751`).
5. **Do not pass raw `outpost-calendar-<evt>-<occ>` as `apns-collapse-id`:** it is 68–122 bytes and violates APNs's 64-byte hard cap (`400 BadCollapseId`). Use a deterministic <=64-byte hash (e.g., `op_` + base64url SHA-256 of the canonical tag) for `apns-collapse-id` and store the canonical `outpost-*` tag in `userInfo`.
6. **Split Android FCM priorities strictly:** `android.priority: "HIGH"` data-only messages ONLY for user-visible alerts (always posting hydrated or fallback notification to protect the 7-day FCM quota from deprioritization); `android.priority: "NORMAL"` for silent `op: "dismiss"` cancel messages (`NotificationManager.cancel(tag, FIXED_ID)`).
7. **Design iOS cross-device dismissal as layered best-effort + authoritative sweep:** Silent background pushes (`apns-push-type: background`, `apns-priority: 5`, capped at ~2–3/hr by Apple) + badge-only updates (`apns-push-type: alert`, `aps: {badge: N}`, honoring `badge_mode`) + mandatory foreground/app-open `getDeliveredNotifications()` sweep. Do not rely on silent NSE suppression without Apple's restricted `com.apple.developer.usernotifications.filtering` entitlement.
8. **Stay on Expo CNG with zero EAS lock-in:** `@bacons/apple-targets` (`notification-service`) for iOS + native Kotlin `FirebaseMessagingService` config plugin (outranking `expo-notifications`'s `priority="-1"`) for Android, built and signed locally via `npx expo prebuild --clean` + Xcode / Gradle.

---

## Primary Sources

### Outpost Repository
- [docs/adr/0026-web-push-notifications.md](../adr/0026-web-push-notifications.md) — Zero-content rule, allowlist, admin toggle, tag format, cross-device dismissal.
- [docs/adr/0008-web-ui-shell-navigation-and-design-system.md](../adr/0008-web-ui-shell-navigation-and-design-system.md) & `internal/settings/preferences.go:36` — Unified `badge_mode` (`dot`, `count`, `off`).
- `internal/webpush/service.go:30-111,488-796` — Zero-content `Payload`, `PoolIO` delivery, `MaxMailPushesPerBatch`, `404`/`410` pruning.
- `internal/webpush/allowlist.go:20-97` — Browser push host allowlist.
- `internal/httpapi/webpush.go:63-214,272-478` — `GET /api/v1/push/notifications/{id}`, `PushNotificationDetail`, `outpost-*` tags, `Resolved` flag.
- `internal/auth/oauth.go:39-45,717-751,793-830` — 15-minute access tokens, 20-second `refreshGrace` `RetryEnvelope`, post-grace `DeleteOAuthFamily` revocation.
- `internal/id/id.go:169-178` — 40-byte `<prefix>_<uuidv7>` resource IDs.
- `internal/outbound/provider.go:1-45` — Outbound SSRF destination policy.
- `web/public/sw.js:27-153` — Reference zero-content hydration & fallback behavior.

### Apple APNs & iOS
- [Establishing a token-based connection to APNs](https://developer.apple.com/documentation/usernotifications/establishing-a-token-based-connection-to-apns)
- [Sending notification requests to APNs](https://developer.apple.com/documentation/usernotifications/sending-notification-requests-to-apns)
- [Handling notification responses from APNs](https://developer.apple.com/documentation/usernotifications/handling-notification-responses-from-apns)
- [Generating a remote notification](https://developer.apple.com/documentation/usernotifications/generating-a-remote-notification)
- [Pushing background updates to your app](https://developer.apple.com/documentation/usernotifications/pushing-background-updates-to-your-app)
- [`UNNotificationServiceExtension`](https://developer.apple.com/documentation/usernotifications/unnotificationserviceextension)
- [Modifying content in newly delivered notifications](https://developer.apple.com/documentation/usernotifications/modifying-content-in-newly-delivered-notifications)
- [`didReceive(_:withContentHandler:)`](https://developer.apple.com/documentation/usernotifications/unnotificationserviceextension/didreceive(_:withcontenthandler:)) & [`serviceExtensionTimeWillExpire()`](https://developer.apple.com/documentation/usernotifications/unnotificationserviceextension/serviceextensiontimewillexpire())
- [`com.apple.developer.usernotifications.filtering` Entitlement](https://developer.apple.com/documentation/bundleresources/entitlements/com.apple.developer.usernotifications.filtering)
- [`removeDeliveredNotifications(withIdentifiers:)`](https://developer.apple.com/documentation/usernotifications/unusernotificationcenter/removedeliverednotifications(withidentifiers:))
- [Sharing access to Keychain items among a collection of apps](https://developer.apple.com/documentation/security/sharing-access-to-keychain-items-among-a-collection-of-apps)
- [`kSecAttrAccessibleAfterFirstUnlock`](https://developer.apple.com/documentation/security/ksecattraccessibleafterfirstunlock)
- [`NSFileCoordinator`](https://developer.apple.com/documentation/foundation/nsfilecoordinator)
- [`BGAppRefreshTask`](https://developer.apple.com/documentation/backgroundtasks/bgapprefreshtask)

### Firebase Cloud Messaging & Android
- [FCM HTTP v1 REST API: `projects.messages`](https://firebase.google.com/docs/reference/fcm/rest/v1/projects.messages)
- [FCM: Authorize send requests](https://firebase.google.com/docs/cloud-messaging/auth-server)
- [FCM: Set and manage Android message priority](https://firebase.google.com/docs/cloud-messaging/android/message-priority)
- [FCM: Understanding message delivery](https://firebase.google.com/docs/cloud-messaging/understand-delivery)
- [Android: Optimize for Doze and App Standby](https://developer.android.com/training/monitoring-device-state/doze-standby)
- [Android: `NotificationManager`](https://developer.android.com/reference/android/app/NotificationManager)
- [Android: `PeriodicWorkRequest`](https://developer.android.com/reference/androidx/work/PeriodicWorkRequest)

### UnifiedPush & Web Push Standards
- [UnifiedPush Developer Introduction](https://unifiedpush.org/developers/intro/)
- [UnifiedPush Android Specification](https://unifiedpush.org/developers/spec/android/)
- [UnifiedPush Definitions](https://unifiedpush.org/developers/spec/definitions/)
- [UnifiedPush FAQ (iOS limitations & RFC 8291)](https://unifiedpush.org/users/faq/)
- [RFC 8030 (Generic Event Delivery Using HTTP Push)](https://www.rfc-editor.org/rfc/rfc8030)
- [RFC 8291 (Message Encryption for Web Push)](https://www.rfc-editor.org/rfc/rfc8291)
- [RFC 8292 (VAPID)](https://www.rfc-editor.org/rfc/rfc8292)

### Self-Hosted Precedents
- [Home Assistant: `mobile-apps-fcm-push`](https://github.com/home-assistant/mobile-apps-fcm-push)
- [Home Assistant Companion Docs: Privacy, rate limiting and security](https://companion.home-assistant.io/docs/notifications/notification-details/)
- [Home Assistant Companion Docs: Local Push](https://companion.home-assistant.io/docs/notifications/notification-local/)
- [Nextcloud Notifications: `docs/push-v2.md`](https://github.com/nextcloud/notifications/blob/master/docs/push-v2.md)
- [Mattermost: Hosted Push Notification Service (HPNS)](https://docs.mattermost.com/deploy/mobile-hpns.html)
- [Mattermost Developer Docs: Push Notification Service](https://developers.mattermost.com/contribute/mobile/push-notifications/service/)
- [Mattermost: `mattermost-push-proxy` (`server/apple_notification_server.go`)](https://github.com/mattermost/mattermost-push-proxy/blob/master/server/apple_notification_server.go)
- [Matrix Push Gateway API Specification](https://spec.matrix.org/latest/push-gateway-api/)
- [Matrix Sygnal Push Gateway](https://github.com/element-hq/sygnal)
- [Zulip: Mobile Push Notification Service](https://zulip.readthedocs.io/en/latest/production/mobile-push-notifications.html)
- [Immich: `email-notification.mdx`](https://github.com/immich-app/immich/blob/main/docs/docs/administration/email-notification.mdx)

### Expo CNG, Config Plugins, and Local Builds
- [Expo: Continuous Native Generation (CNG)](https://docs.expo.dev/workflow/continuous-native-generation/)
- [Expo: Prebuild](https://docs.expo.dev/workflow/prebuild/)
- [Expo: Config Plugins Introduction](https://docs.expo.dev/config-plugins/introduction/) & [Plugins and Mods](https://docs.expo.dev/config-plugins/plugins-and-mods/)
- [Expo: Local app development](https://docs.expo.dev/guides/local-app-development/)
- [Expo Notifications SDK](https://docs.expo.dev/versions/latest/sdk/notifications/) & [`expo-notifications` `AndroidManifest.xml`](https://github.com/expo/expo/blob/main/packages/expo-notifications/android/src/main/AndroidManifest.xml)
- [Expo SecureStore SDK (`accessGroup` & `keychainAccessible`)](https://docs.expo.dev/versions/latest/sdk/securestore/)
- [`@bacons/apple-targets` (`notification-service` target)](https://github.com/evanbacon/expo-apple-targets)
