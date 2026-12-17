# Mobile Distribution, App Review, Signing, and Deep Linking for Self-Hosted Apps

**Research ticket**: [#979](https://github.com/tumbleweedlabs/outpost/issues/979) (parent map [#975](https://github.com/tumbleweedlabs/outpost/issues/975))  
**Feeds into**: [#988](https://github.com/tumbleweedlabs/outpost/issues/988) (distribution, signing, release pipeline, self-hoster onboarding) and [#986](https://github.com/tumbleweedlabs/outpost/issues/986) (OS integration: share sheet, Share Links, deep links, notification routing)

---

## Executive Summary

- **Apple App Store & TestFlight**: Self-hosted apps pass App Review routinely when they supply a live, globally reachable demo `Instance` + non-2FA credentials in App Store Connect ([Guideline 2.1](https://developer.apple.com/app-store/review/guidelines/)). Outpost's self-hosted login + optional Admin-configured OIDC falls under [Guideline 4.8](https://developer.apple.com/app-store/review/guidelines/) exemptions (own account system, enterprise/business, and dedicated mail/service client), **provided** the app does not bundle consumer third-party social login SDKs for a primary Outpost account and Review Notes explain the self-hosted model. Each iOS extension (`UNNotificationServiceExtension`, Share Extension) requires its own child Bundle ID, App ID, and Provisioning Profile sharing an App Group + Keychain access group. Local/CI Xcode builds upload directly via `xcodebuild -exportArchive` (`destination=upload`) or `xcrun altool --upload-package` with an App Store Connect API `.p8` key — no EAS Submit required (`notarytool` is macOS-only and cannot upload iOS builds).
- **Google Play, GitHub Releases APK, and F-Droid**: Google Play mandates `.aab` and Play App Signing; **bringing your own signing key via PEPK** lets Play Store and GitHub Releases APKs share one certificate so users can switch channels without uninstalling (Home Assistant model), whereas Google-generated keys force separate signatures (Immich model). New personal Play accounts (created after Nov 13, 2023) face a 12-tester / 14-day closed-test gate (organization accounts are exempt). Broad media (`READ_MEDIA_*`), `FOREGROUND_SERVICE_*`, `READ_CONTACTS`, `CALL_PHONE`, and `SMS`/`Call Log` permissions trigger Play Console declarations or outright bans — Outpost should use Android Photo Picker, `Intent.ACTION_DIAL`, and `Intent.ACTION_PICK` wherever possible. **F-Droid main repository strictly bans Google Play Services and `firebase-messaging`**, requiring a Firebase-free Gradle flavor (via Expo Config Plugin injecting `productFlavors` + disabling `GoogleServicesTask`) paired with UnifiedPush or push-disabled/SSE fallback, or distribution via a self-hosted F-Droid repo (Bitwarden pattern), IzzyOnDroid, or Obtainium.
- **Deep Links & Share Links on Arbitrary Self-Hosted Domains**: Neither Apple Universal Links (`com.apple.developer.associated-domains`) nor Android App Links (`android:autoVerify="true"` + `assetlinks.json`) can claim arbitrary user-owned domains from a single compiled binary, and Android 12+ routes unverified `https://` intents directly to the default browser. Outpost should keep its RFC 8252 reverse-DNS custom URI scheme (`com.tumbleweedlabs.outpost:/oauth/callback`, already seeded at `internal/db/migrations/00005_oidc_oauth.sql:38`) with `ASWebAuthenticationSession` / Android Custom Tabs + mandatory PKCE (`S256`) for OAuth, and handle `Share Link`s (`/s/<token>`, `internal/httpapi/shares_public.go:172`) and cross-App deep links via an explicit web-page "Open in Outpost" handoff banner, Share Sheet URL intake, and validated internal custom-scheme routes.

---

## 1. Apple App Store & TestFlight for Self-Hosted Client Apps

### 1.1 App Store Review Guidelines

| Guideline | Policy Requirement (Primary Source) | Impact on Outpost |
| --- | --- | --- |
| **2.1 App Completeness** | Submissions must be final versions with working URLs. *"Include demo account info (and turn on your back-end service!) if your app includes a login."* A built-in demo mode in lieu of a demo account requires prior Apple approval and must exhibit full functionality ([App Review Guidelines §2.1](https://developer.apple.com/app-store/review/guidelines/)). | Because Outpost starts on a server URL entry screen (verified via `GET /api/v1/meta`, `internal/httpapi/router.go:281`), **App Review cannot test the app without a live server**. Tumbleweed Labs must maintain a publicly reachable Showcase/demo `Instance` (globally accessible over HTTPS + IPv6 per §2.5.5, no VPN/Tailscale/2FA/SMS blocker) and provide the Instance URL + persistent reviewer credentials in App Store Connect's *App Review Information* and *Notes*. |
| **4.8 Login Services (Sign in with Apple)** | Apps using a third-party or social login service (Google Sign-In, Facebook, X, LinkedIn, Amazon, WeChat, etc.) to set up or authenticate the user's *primary account* must offer an equivalent privacy-preserving login (Sign in with Apple). **Explicit exemptions**: (1) app exclusively uses your company's own account setup and sign-in systems; (2) alternative app marketplace login; (3) education, enterprise, or business app requiring an existing education/enterprise account; (4) government/industry-backed citizen eID; (5) **client for a specific third-party service where users sign in to their mail, social media, or other third-party account directly to access their content** ([App Review Guidelines §4.8](https://developer.apple.com/app-store/review/guidelines/)). | Outpost's built-in password/passkey login authenticates directly against the user's own self-hosted `Instance` (exempt under (1), (3), and (5) as a dedicated mail/workspace client). Optional OIDC is configured per-Instance by an `Admin` (e.g., Authentik, Keycloak, Okta, Authelia), not bundled as a consumer social SDK in the app binary. **Practical review precaution**: keep the App Review demo `Instance` configured with standard email/password login (no Google/GitHub consumer OIDC buttons on the review server) and state in *App Review Notes* that Outpost is a self-hosted workspace/mail client whose server Admins optionally configure organizational OIDC. |
| **2.5.4 Multitasking & Background Modes** | *"Multitasking apps may only use background services for their intended purposes: VoIP, audio playback, location, task completion, local notifications, etc."* ([App Review Guidelines §2.5.4](https://developer.apple.com/app-store/review/guidelines/); [`UIBackgroundModes`](https://developer.apple.com/documentation/bundleresources/information-property-list/uibackgroundmodes)). | Declare **only** the `UIBackgroundModes` Outpost actually invokes: `remote-notification` (for push/silent-push wakeups) and, if used for background delta sync or resumable `tus` uploads, `fetch` / `processing` via [`BGTaskScheduler`](https://developer.apple.com/documentation/backgroundtasks). Declaring unused background modes (`audio`, `location`, `voip`) causes automatic rejection. |
| **2.5.5 IPv6-Only Networks** | *"Apps must be fully functional on IPv6-only networks."* ([App Review Guidelines §2.5.5](https://developer.apple.com/app-store/review/guidelines/)). | Use hostname URLs and Apple networking APIs (`URLSession`, avoiding hardcoded IPv4 literals); ensure the App Review demo `Instance` works over NAT64/DNS64. |
| **2.5.6 WebKit Rule** | Apps browsing web content must use WebKit (`WKWebView` / `SFSafariViewController` / `ASWebAuthenticationSession`) ([App Review Guidelines §2.5.6](https://developer.apple.com/app-store/review/guidelines/)). | Satisfied naturally by Expo DOM components (`WKWebView` on iOS, preserving `ADR-0034` sandbox/CSP) and `ASWebAuthenticationSession` for OAuth. |

### 1.2 iOS App Extensions, Provisioning Profiles, and Entitlements

Outpost's architecture ([ADR-0026](../adr/0026-web-push-notifications.md) zero-content push + OS share sheet) requires up to two native iOS App Extensions alongside the containing app:

1. **Notification Service Extension (`UNNotificationServiceExtension`)** — required on iOS to honor `ADR-0026`'s zero-content push rule by intercepting an APNs payload carrying `"mutable-content": 1` and an opaque notification ID, then calling `GET /api/v1/push/notifications/{id}` (`internal/httpapi/webpush.go:190`) to hydrate `title`/`body` before display ([`UNNotificationServiceExtension`](https://developer.apple.com/documentation/usernotifications/unnotificationserviceextension)).
   - **Hard OS limits**: Execution window is capped at **30 seconds**, after which iOS invokes `serviceExtensionTimeWillExpire()` for a last-chance fallback before displaying the unmodified generic payload ([`UNNotificationServiceExtension`](https://developer.apple.com/documentation/usernotifications/unnotificationserviceextension)). Memory is tightly constrained (historically ~12–24 MB depending on device/iOS version; exceeding the jetsam limit terminates the extension immediately without running fallback logic). Therefore, the extension should be lightweight native Swift (never boot the React Native JS runtime inside the NSE).
2. **Share Extension** — lets users share files, images, text, or URLs from other iOS apps into Outpost (Drive upload, Notes clip, Mail attachment, or opening a shared Outpost link).

**Signing, Bundle IDs, and Entitlements rules**:
- **Child Bundle IDs**: Every extension is a separate binary inside the `.app` bundle and **must** have its own reverse-DNS Bundle ID prefixed with the main app's Bundle ID (e.g., `com.tumbleweedlabs.outpost`, `com.tumbleweedlabs.outpost.NotificationServiceExtension`, `com.tumbleweedlabs.outpost.ShareExtension`) ([App Extensions / Xcode Signing](https://developer.apple.com/documentation/xcode/configuring-app-groups)).
- **Separate App IDs & Provisioning Profiles**: Each target (main app + each extension) requires its own registered App ID and matching Provisioning Profile in the Apple Developer Portal (managed automatically by Xcode when `-allowProvisioningUpdates` is enabled, or provisioned explicitly in CI).
- **App Groups (`com.apple.security.application-groups`)**: Both the main app and every extension must enable the same App Group ID (e.g., `group.com.tumbleweedlabs.outpost`) in their `.entitlements` files and App IDs so they can share the configured `Instance` URL, non-secret preferences, and staged share-sheet files ([Configuring App Groups](https://developer.apple.com/documentation/xcode/configuring-app-groups)).
- **Keychain Access Groups (`keychain-access-groups`)**: Required across the main app and `UNNotificationServiceExtension` / Share Extension so extensions can read the OAuth access token (or trigger a refresh) stored in the shared Keychain when hydrating notifications or uploading shared files.
- **Push Entitlement (`aps-environment`)**: Enabled on the main app target (`development` for debug, `production` for TestFlight/App Store).

### 1.3 TestFlight Limits and Lifecycle

Per Apple's official [TestFlight overview](https://developer.apple.com/testflight/) and [App Store Connect TestFlight Help](https://developer.apple.com/help/app-store-connect/test-a-beta-version/testflight-overview/):

| Dimension | Internal Testing | External Testing |
| --- | --- | --- |
| **Tester cap** | Up to **100** internal testers per app (must be members of the App Store Connect team with Admin, Account Holder, App Manager, Developer, or Marketing roles). | Up to **10,000** external testers per app (invited by email or via a shareable public link). |
| **Review gate** | **No Beta App Review** — builds are available as soon as App Store Connect finishes processing. | **Beta App Review required** for the first build of each new version string (subsequent builds with the same version typically skip full review). |
| **Build expiration** | **90 days** from upload date. | **90 days** from upload date. |
| **Distribution notes** | Ideal for Outpost core contributors and daily-driver dogfooding. | Ideal for self-hoster beta cohorts; still requires demo `Instance` + credentials in Beta App Review info. |

### 1.4 Local Xcode Archive & CLI Upload Without EAS Submit

Per `ADR-0035` ([`docs/adr/0035-mobile-apps-use-react-native-with-expo.md:17`](../adr/0035-mobile-apps-use-react-native-with-expo.md)), Outpost builds must work locally with Xcode and in standard CI without requiring Expo's hosted EAS Build/Submit service.

1. **Generate native project & archive locally**:
   ```bash
   npx expo prebuild --platform ios
   xcodebuild archive \
     -workspace ios/Outpost.xcworkspace \
     -scheme Outpost \
     -configuration Release \
     -archivePath build/Outpost.xcarchive \
     -allowProvisioningUpdates \
     -authenticationKeyPath ~/Keys/AuthKey_<KEY_ID>.p8 \
     -authenticationKeyID <KEY_ID> \
     -authenticationKeyIssuerID <ISSUER_UUID>
   ```
2. **Direct export + upload via `xcodebuild -exportArchive`** (recommended modern single-step CLI workflow using an [App Store Connect API key](https://developer.apple.com/help/app-store-connect/get-started/app-store-connect-api/) `.p8` file with Admin or App Manager role):
   Set `<key>destination</key><string>upload</string>` and `<key>method</key><string>app-store-connect</string>` (or `app-store`) in `ExportOptions.plist`, then run:
   ```bash
   xcodebuild -exportArchive \
     -archivePath build/Outpost.xcarchive \
     -exportPath build/export \
     -exportOptionsPlist ExportOptions.plist \
     -allowProvisioningUpdates \
     -authenticationKeyPath ~/Keys/AuthKey_<KEY_ID>.p8 \
     -authenticationKeyID <KEY_ID> \
     -authenticationKeyIssuerID <ISSUER_UUID>
   ```
3. **Standalone `.ipa` upload alternatives** ([Upload builds — App Store Connect Help](https://developer.apple.com/help/app-store-connect/manage-builds/upload-builds/)):
   - **`xcrun altool --upload-package`**: Note that `xcrun altool --upload-app` is **deprecated** in modern Xcode toolchains in favor of `--upload-package` (which accepts `--apiKey` + `--apiIssuer` reading `~/.private_keys/AuthKey_<KEY_ID>.p8`, plus bundle metadata flags).
   - **Transporter CLI (`iTMSTransporter`) / Transporter macOS app**: Officially supported for uploading `.ipa` binaries with App Store Connect API keys.
   - **Clarification on `xcrun notarytool`**: `notarytool` replaced `altool` **strictly for macOS Gatekeeper notarization** (`.dmg`, `.pkg`, `.zip` distributed outside the Mac App Store) ([Customizing the Notarization Workflow](https://developer.apple.com/documentation/security/customizing-the-notarization-workflow)). It **cannot** upload iOS builds to App Store Connect or TestFlight.

---

## 2. Google Play Store, Direct GitHub Releases APK, and F-Droid

### 2.1 Google Play Console Requirements

1. **Android App Bundle (`.aab`) & Play App Signing**:
   - New apps published on Google Play **must** be uploaded as Android App Bundles (`.aab`) and enrolled in **Play App Signing** ([Android App Bundle](https://developer.android.com/guide/app-bundle); [Use Play App Signing](https://support.google.com/googleplay/android-developer/answer/9842756)).
   - Under Play App Signing, Google holds the **app signing key** (used to sign APKs delivered to users), while the developer holds an **upload key** (used to sign `.aab` uploads; resettable via Play Console if lost) ([Sign your app](https://developer.android.com/studio/publish/app-signing)).
   - **Critical signing decision — Bring Your Own Key (PEPK)**: When creating the app in Play Console, **do not let Google generate an unexportable signing key** if Outpost wants Play Store installs and GitHub Releases APKs to be interchangeable in-place. Instead, generate an offline master Android release keystore (`keytool`), export and encrypt it with Google's **PEPK tool (`pepk.jar`)**, upload it as the app signing key, and register a separate day-to-day upload key ([Use Play App Signing](https://support.google.com/googleplay/android-developer/answer/9842756); [Sign your app](https://developer.android.com/studio/publish/app-signing)).
2. **Personal Developer Account Closed Testing Gate**:
   - Personal Google Play developer accounts created **after November 13, 2023** must run a closed test with **at least 12 testers opted in continuously for at least 14 days** before applying for Production access ([App testing requirements for new personal developer accounts](https://support.google.com/googleplay/android-developer/answer/14151465)).
   - **Organization developer accounts** (registered with a D-U-N-S number) are **exempt** from this closed-testing prerequisite.
3. **Permissions & Play Console App Content Declarations**:
   All active tracks — including old Internal/Closed/Open testing tracks — are scanned by Play Console policy checks. Stale test tracks declaring removed permissions will block Production releases.

| Permission / Capability | Android / Google Play Policy (Primary Source) | Guidance for Outpost |
| --- | --- | --- |
| **`POST_NOTIFICATIONS`** | Runtime opt-in permission starting on Android 13 (API 33) ([Notification runtime permission](https://developer.android.com/develop/ui/views/notifications/notification-permission)). | Request in-context during onboarding or Settings; degrade cleanly when denied. |
| **Foreground Services (`FOREGROUND_SERVICE_*`)** | Android 14 (API 34+) requires an explicit `android:foregroundServiceType` in the manifest ([Foreground service types](https://developer.android.com/develop/background-work/services/fgs/service-types)). Play Console requires a declaration under *App content* describing user-visible functionality, impact if deferred, and a **demonstration video URL** ([Foreground service requirements](https://support.google.com/googleplay/android-developer/answer/13392821)). | Avoid declaring `FOREGROUND_SERVICE_DATA_SYNC` unless strictly needed for large Drive `tus` uploads (and note `WorkManager` expedited/user-initiated data transfer jobs on API 34+ avoid many FGS restrictions). If declared, record and link an unlisted demo video in Play Console. |
| **Photo & Video (`READ_MEDIA_IMAGES`, `READ_MEDIA_VIDEO`)** | Restricted strictly to apps whose core functionality requires persistent broad gallery access; occasional pickers must use the system **Android Photo Picker** without permissions ([Restricted Permissions with minimum scope alternatives](https://support.google.com/googleplay/android-developer/answer/16935362)). | **Do not declare `READ_MEDIA_*`** for v1 Mail attachments, Notes images, or manual Drive uploads — use Android Photo Picker (`ACTION_PICK_IMAGES` / Expo image picker with Photo Picker) and Storage Access Framework (`ACTION_OPEN_DOCUMENT`), which require zero storage/media permissions and zero Play declarations. (Only revisit if automatic camera-roll backup is ever added later.) |
| **SMS & Call Log (`READ_SMS`, `SEND_SMS`, `READ_CALL_LOG`, etc.)** | Strictly restricted to Default SMS/Phone handlers or narrow approved exceptions; requires Permissions Declaration Form ([Use of SMS or Call Log permission groups](https://support.google.com/googleplay/android-developer/answer/10208820)). | **Never declare** any SMS or Call Log permissions. |
| **Contacts & Phone Calls (`READ_CONTACTS`, `CALL_PHONE`)** | `ACTION_DIAL` opens the system dialer pre-filled with **zero permissions**; `CALL_PHONE` places calls directly and triggers scrutiny. `Intent.ACTION_PICK` grants one-time contact read without `READ_CONTACTS`; broad `READ_CONTACTS` requires privacy disclosure and justification ([Common Intents](https://developer.android.com/guide/components/intents-common)). | Because Outpost hosts its own Contacts app over `/api/v1` (and CardDAV handles OS contact sync per `ADR-0004` / `ADR-0035`), **never declare `CALL_PHONE` or `READ_CONTACTS`** — launch native calls via `tel:` (`ACTION_DIAL`) and mail via `mailto:`. |
| **Self-Updating APKs** | Play Store apps must not download executable code/APKs to update themselves outside Google Play ([Device and Network Abuse](https://support.google.com/googleplay/android-developer/answer/16559646)). | Any in-app update banner in the Play flavor must link to the Play Store or be informational only; self-downloading APK updates must never ship in the Play Store `.aab`. |

### 2.2 Direct APK Distribution via GitHub Releases & Obtainium

- **Signing key strategy**:
  - If Outpost uses **PEPK bring-your-own-key** with Play App Signing, the GitHub Releases APK and Google Play AAB share the **exact same signing certificate**. Users can migrate freely between Google Play and GitHub Releases / Obtainium without losing local app data or uninstalling (matching [Home Assistant Companion](https://companion.home-assistant.io/docs/core/android-flavors/)).
  - If Google generates the Play App Signing key instead, Play Store and GitHub Releases will have **different SHA-256 fingerprints** (matching [Immich](https://docs.immich.app/features/mobile-app/)), forcing a full uninstall/reinstall to switch channels.
  - Publish the release certificate's **SHA-256 fingerprint** in Outpost's docs/README so security-conscious self-hosters can verify APKs (standard practice across Home Assistant and Immich).
- **Obtainium compatibility** ([`ImranR98/Obtainium`](https://github.com/ImranR98/Obtainium)):
  - Obtainium tracks GitHub Releases directly and verifies APK signatures on update (preventing key-swap tampering).
  - Keep deterministic GitHub Release asset filenames (e.g., `outpost-android-universal.apk` or clear flavor/ABI suffixes like `outpost-standard-arm64-v8a.apk`, `outpost-foss-arm64-v8a.apk`) so Obtainium regex matching stays stable across releases.
  - **Self-hoster UX pattern (Immich)**: Outpost's web `User Settings` can optionally expose a one-click Obtainium configuration link/QR code pointing at `tumbleweedlabs/outpost` GitHub Releases (as Immich does on its server's Utilities page, [Immich Mobile App docs](https://docs.immich.app/features/mobile-app/)).

### 2.3 F-Droid Compatibility, Proprietary Blobs, and Expo Build Flavors

#### F-Droid Main Repository Rules
Per F-Droid's official [Inclusion Policy](https://f-droid.org/docs/Inclusion_Policy/), [Anti-Features](https://f-droid.org/docs/Anti-Features/), and [Reproducible Builds](https://f-droid.org/docs/Reproducible_Builds/):

- **100% FLOSS requirement**: Source code, every library/JAR dependency, and the build toolchain must be FLOSS.
- **Proprietary blobs strictly forbidden**: *"The implementation of proprietary tracking or advertising libraries and analytics tools such as Google Play Services and Firebase and Crashlytics and proprietary ad/tracking SDKs are strictly forbidden in all applications. Upstream developers must implement either a FLOSS alternative or a build flavour that does not require these dependencies"* ([F-Droid Inclusion Policy](https://f-droid.org/docs/Inclusion_Policy/)).
- **Build server compilation & signing**: F-Droid's build servers compile from public source and sign with F-Droid's own key by default (different signature from Play/GitHub, plus typical multi-day build lag). Enabling [Reproducible Builds](https://f-droid.org/docs/Reproducible_Builds/) allows F-Droid to verify a bit-for-bit match against the developer's signed GitHub APK and distribute the developer's signature — though reproducing React Native/Hermes/NDK builds across toolchains is significantly harder than pure Kotlin apps.
- **Anti-Features**: Even in FOSS builds, non-free server connections or optional non-free network services can trigger Anti-Feature tags (`NonFreeNet`, etc., though self-hosted clients connecting to user-controlled FLOSS servers like Outpost avoid `NonFreeNet` when no proprietary relay is hardcoded).

#### What a FOSS Flavor Entails in an Expo / React Native Build
In an Expo CNG (`npx expo prebuild`) codebase ([Expo Prebuild](https://docs.expo.dev/workflow/prebuild/)):
- `expo-notifications` uses **Firebase Cloud Messaging (`firebase-messaging` / `com.google.gms.google-services`)** for Android remote push notifications (local scheduled notifications work without FCM) ([Expo Notifications](https://docs.expo.dev/versions/latest/sdk/notifications/)).
- To build a truly Firebase-free FOSS APK alongside a standard Play/FCM build:
  1. **Custom Expo Config Plugin** (`withAppBuildGradle` / `withProjectBuildGradle`): Inject Gradle `flavorDimensions` + `productFlavors` (e.g., `standard` vs `foss`), matching the pattern used by Bitwarden (`standard` vs `fdroid`, [`bitwarden/android` `app/build.gradle.kts`](https://github.com/bitwarden/android/blob/main/app/build.gradle.kts)) and Nextcloud (`gplay` vs `generic`, [`nextcloud/android` `app/build.gradle.kts`](https://github.com/nextcloud/android/blob/master/app/build.gradle.kts)).
  2. **Scope proprietary dependencies & disable Gradle tasks**: Attach `firebase-messaging` and Google Play Services only to `standardImplementation`, conditionally apply `com.google.gms.google-services` only for non-`foss` tasks (or disable `GoogleServicesTask` on `foss`, as Bitwarden does), and ensure Expo autolinking does not pull FCM into `foss` (either by conditionally excluding the FCM push module in `foss` prebuild via an env flag such as `OUTPOST_ANDROID_FLAVOR=foss` or by isolating FCM behind a small flavor-scoped native module rather than a globally autolinked Firebase dependency).
  3. **Push transport in the FOSS flavor**: Choose one of two proven approaches:
     - **UnifiedPush** ([unifiedpush.org](https://unifiedpush.org/)): User installs an independent distributor (ntfy, NextPush, Sunup) on their phone; Outpost server sends zero-content push wakes to the user's UnifiedPush endpoint (reusing Web Push / VAPID mechanics!). Used by Nextcloud Android's `generic` flavor.
     - **Push-disabled / foreground SSE + local reminders**: Strip remote push entirely on the FOSS build and rely on foreground SSE + periodic background sync (used by Bitwarden's `fdroid` flavor; Home Assistant's `minimal` flavor uses a persistent WebSocket foreground service).

#### Comparison of Alternative Android FOSS Distribution Channels

| Channel | Firebase/GMS Allowed? | Release Latency | Signing Key | Maintainer Overhead |
| --- | --- | --- | --- | --- |
| **F-Droid Main Repo** | **No** (strictly forbidden; source-built on F-Droid servers) | Multi-day to multi-week lag (risks client/server skew, though Outpost's additive `/api/v1` mitigates this) | F-Droid server key (unless Reproducible Builds configured) | High (F-Droid metadata PRs, strict source-only React Native/Hermes build recipe) |
| **Self-Hosted F-Droid Repo** (Bitwarden pattern) | Technically maintainer's choice, but F-Droid users expect FOSS/no-FCM | **Immediate** (published from Outpost CI to static repo host) | Outpost's own release key | Medium (CI runs `fdroid update` + hosts static repo index) |
| **IzzyOnDroid** ([izzyondroid.org](https://izzyondroid.org/)) | Flags/rejects Firebase/trackers via Anti-Features; requires clean FOSS GitHub Release APK | Fast (~24h automatic poll of GitHub Releases) | Outpost's own release key (re-serves upstream APK) | Low (one inclusion request + clean `foss` APK on GitHub Releases) |
| **GitHub Releases + Obtainium** | Any flavor (can publish both `standard` and `foss` APKs) | **Immediate** | Outpost's own release key (identical to Play Store if PEPK used) | **Lowest** (CI attaches APKs to GitHub Releases) |

---

## 3. Deep Links, Share Links, and Universal Links / App Links for Arbitrary Self-Hosted Domains

### 3.1 Why Universal Links and Android App Links Cannot Claim Arbitrary Self-Hosted Domains

Both OS verified-link systems bind a **compile-time allowlist of domains inside the app binary** to a **cryptographic proof file hosted on each domain**:

1. **Apple Universal Links (`apple-app-site-association` / AASA)**:
   - Domains must be compiled and code-signed into the app's `com.apple.developer.associated-domains` entitlement (`applinks:<host>`) ([Supporting Associated Domains](https://developer.apple.com/documentation/xcode/supporting-associated-domains)).
   - Wildcards are limited to subdomains of a known registrable domain (`applinks:*.example.com`) — Apple does **not** permit `applinks:*` or dynamic runtime registration of user-entered self-hosted domains ([TN3155: Debugging Universal Links](https://developer.apple.com/documentation/technotes/tn3155-debugging-universal-links)).
   - On iOS 14+, Apple fetches `https://<domain>/.well-known/apple-app-site-association` via **Apple's CDN** (`app-site-association.cdn-apple.com`), meaning LAN-only or Tailscale-only self-hosted instances cannot be fetched by Apple's CDN even if a domain were compiled in ([TN3155](https://developer.apple.com/documentation/technotes/tn3155-debugging-universal-links)).

2. **Android App Links (`assetlinks.json`)**:
   - `<intent-filter android:autoVerify="true">` in `AndroidManifest.xml` requires explicit compile-time `android:host` values; arbitrary host wildcards (`*`) are not eligible for App Links verification ([Verify Android App Links](https://developer.android.com/training/app-links/verify-android-applinks)).
   - At install/update time, Android fetches `https://<host>/.well-known/assetlinks.json` (strictly HTTPS, `200 OK`, `Content-Type: application/json`, **no redirects**, matching package name + SHA-256 cert fingerprint) ([Verify Android App Links](https://developer.android.com/training/app-links/verify-android-applinks)).
   - **Verification failure trap**: If any single host in an `autoVerify="true"` filter fails verification, the entire filter's verification can fail.
   - **Android 12+ (API 31+) breaking behavior**: Unverified `http`/`https` web intents **no longer show an app disambiguation chooser** — Android sends them straight to the **default browser** unless the user manually approves the domain in *App Info > Open by default > Add link* ([Android App Links / Android 12 web intent resolution](https://developer.android.com/training/app-links)).

**Conclusion**: A single Outpost binary distributed through the App Store, Google Play, or GitHub Releases **cannot** automatically intercept `https://<arbitrary-user-instance>/...` URLs via Universal Links or Android App Links.

### 3.2 Practical Patterns for Self-Hosted Mobile Apps

#### A. OAuth 2.0 Native Sign-In (`RFC 8252`)
Outpost already implements RFC 8252's native-app flow with a seeded public client `outpost-mobile` using the reverse-DNS private-use URI scheme `com.tumbleweedlabs.outpost:/oauth/callback` (`internal/db/migrations/00005_oidc_oauth.sql:38`) and PKCE (`S256`).

- **External User-Agent (Required)**: Must use `ASWebAuthenticationSession` on iOS ([`ASWebAuthenticationSession`](https://developer.apple.com/documentation/authenticationservices/aswebauthenticationsession)) and Android Custom Tabs on Android — **never** embedded WebViews ([RFC 8252 §4, §8.12](https://datatracker.ietf.org/doc/html/rfc8252)).
- **Why Private-Use Reverse-DNS Scheme Is Required Here**: While [RFC 8252 §7.2](https://datatracker.ietf.org/doc/html/rfc8252) prefers claimed `https` redirect URIs when a single SaaS domain exists, [RFC 8252 §7.1](https://datatracker.ietf.org/doc/html/rfc8252) explicitly standardizes reverse-DNS private-use URI schemes (`com.tumbleweedlabs.outpost:/oauth/callback`) — which is the only viable portable choice when the authorization server lives on arbitrary self-hosted domains.
- **Custom Scheme Hijack Risk & Platform Differences**:
  - **iOS (`ASWebAuthenticationSession`)**: Safe against cross-app scheme hijacking during OAuth because iOS routes the `callbackURLScheme` directly to the initiating `ASWebAuthenticationSession` instance's completion handler, even if another installed app registers the same custom scheme ([`ASWebAuthenticationSession`](https://developer.apple.com/documentation/authenticationservices/aswebauthenticationsession)). *(Outside `ASWebAuthenticationSession`, general custom-scheme URLs dispatched via `UIApplication.open` have undefined priority if two apps register the same scheme.)*
  - **Android (Custom Tabs)**: Custom Tabs hands the redirect back via a standard `ACTION_VIEW` intent. A malicious app on the same device can declare the identical `com.tumbleweedlabs.outpost` scheme in its manifest and either trigger a chooser or intercept the authorization code.
  - **Mandatory Mitigations ([RFC 8252 §8.1, §8.10](https://datatracker.ietf.org/doc/html/rfc8252))**:
    1. **PKCE (`S256`) enforced on the server**: Even if a malicious app steals the authorization code via scheme hijacking, it cannot exchange it at `/oauth/token` without the app's in-memory `code_verifier`.
    2. **Cryptographic `state` validation** bound to the pending sign-in session and target `Instance` URL (prevents authorization server mix-up and CSRF).
    3. **Never pass bearer tokens, refresh tokens, or session cookies in custom-scheme URLs.**

#### B. Opening Outpost `Share Link`s (`/s/<token>`) and Cross-App Deep Links In-App

Because `/s/<token>` (`internal/httpapi/shares_public.go:172`) and internal Outpost web URLs live on each self-hoster's arbitrary domain, self-hosted apps combine four complementary patterns:

1. **Web-to-App Handoff Banner / Button (Recommended Primary Pattern)**:
   - When an Outpost web page (including `/s/<token>` Share Links and authenticated Mail/Drive/Notes/Calendar/Contacts/Tasks routes) loads in a mobile browser, render a non-intrusive **"Open in Outpost"** button/banner linking to a custom URI scheme (e.g., `outpost://open?url=<percent-encoded-https-url>` or `com.tumbleweedlabs.outpost://open?url=...`).
   - Works identically across arbitrary custom domains, LAN IPs, and Tailscale Serve hostnames; gracefully keeps working in the browser if the app is not installed (critical for public `/s/<token>` recipients who do not use Outpost).
2. **OS Share Sheet / Paste-URL Intake**:
   - Register Outpost's iOS Share Extension and Android `ACTION_SEND` (`text/plain`) intent filter to accept shared URLs. If a shared URL matches the user's signed-in `Instance` origin (or `/s/<token>`), offer **"Open in Outpost"** alongside **"Save to Notes / Drive"**.
3. **Internal Custom Scheme for Notifications, Widgets, and Shortcuts**:
   - Mirror Home Assistant's `homeassistant://navigate/<path>` pattern ([Home Assistant URL Handler](https://companion.home-assistant.io/docs/integrations/url-handler/)) for in-app navigation from push notification taps (using the `url` field returned by `GET /api/v1/push/notifications/{id}`), widgets, and OS shortcuts.
   - **Security invariant for custom-scheme links**: Validate incoming `open?url=...` targets strictly — only make authenticated `/api/v1` requests if the URL's origin matches the currently signed-in `Instance` URL; treat foreign origins (e.g., someone else's `/s/<token>` Share Link) as unauthenticated public views or open them in `SFSafariViewController`/Custom Tabs; never execute state-changing actions from a deep link without an explicit in-app confirmation step.
4. **Optional Central Redirector Domain (Trade-off — Home Assistant `my.home-assistant.io` Pattern)**:
   - Home Assistant operates [`my.home-assistant.io`](https://my.home-assistant.io/faq/), a single project-owned HTTPS domain that **can** host AASA + `assetlinks.json` and redirects to the user's own instance URL stored in browser `localStorage` or the app.
   - **Trade-off for Outpost**: Useful only for project-authored documentation links; unsuitable for user-generated `/s/<token>` Share Links because it would route private/self-hosted share URLs through central infrastructure (conflicting with Outpost's zero-central-dependency self-hosted posture).

---

## 4. Peer Comparison: How Self-Hosted Apps Ship

| Project | iOS Distribution | Android Channels | Gradle Flavors / Firebase Handling | Play vs GitHub Signing Key | Deep Link / OAuth Pattern |
| --- | --- | --- | --- | --- | --- |
| **Home Assistant Companion** ([Android Flavors](https://companion.home-assistant.io/docs/core/android-flavors/), [URL Handler](https://companion.home-assistant.io/docs/integrations/url-handler/)) | App Store + TestFlight | Play Store (`full`), GitHub Releases (`full` & `minimal`), F-Droid (`minimal`) | Two flavors (`full` with GMS/FCM; `minimal` with WebSocket Local Push, no GMS/Firebase, separate app ID `.minimal`) | **Same key** for Play & GitHub (`11:19:4B:...`); separate F-Droid key (`17:48:52:...`) | `homeassistant://` custom scheme + optional [`my.home-assistant.io`](https://my.home-assistant.io/faq/) redirector |
| **Nextcloud Android** ([`nextcloud/android` `app/build.gradle.kts`](https://github.com/nextcloud/android/blob/master/app/build.gradle.kts)) | App Store + TestFlight | Play Store (`gplay`), F-Droid (`generic`) | Two flavors (`gplay` pulls `libs.bundles.gplay` for FCM; `generic` strips GMS/FCM and supports **UnifiedPush**) | Separate F-Droid key vs Play Store | Custom URL scheme (`nc://`) + Login Flow v2 via external browser |
| **Immich** ([Mobile App Docs](https://docs.immich.app/features/mobile-app/), [`mobile/android/app/build.gradle`](https://github.com/immich-app/immich/blob/main/mobile/android/app/build.gradle)) | App Store + TestFlight | Play Store, GitHub Releases APK, **Obtainium** (config link served by server's Utilities page), F-Droid | F-Droid build script uncomments `exclude group: 'com.google.android.gms'` (`build.gradle:115-117`) | **Three different keys**: Play (`5A:22:C1:...`), GitHub (`86:C5:C4:...`), F-Droid (`FA:8B:43:...`) | Server endpoint URL entry + OAuth custom scheme callback |
| **Bitwarden** ([`bitwarden/android` `app/build.gradle.kts`](https://github.com/bitwarden/android/blob/main/app/build.gradle.kts)) | App Store + TestFlight | Play Store (`standard`), GitHub Releases, **Self-hosted F-Droid repo** (`mobileapp.bitwarden.com/fdroid/repo`) | Two flavors (`standard` adds FCM + Crashlytics via `standardImplementation`; `fdroid` disables `GoogleServicesTask` & strips push) | Bitwarden signs its own self-hosted F-Droid repo APKs | Custom scheme + native password manager autofill APIs |

---

## 5. Direct Takeaways for Downstream Tickets

### For #988 (Distribution, Signing, Release Pipeline & Self-Hoster Onboarding)
1. **Apple Review readiness**: Plan a persistent, publicly reachable Showcase/demo `Instance` (HTTPS + IPv6, password login, no 2FA/SMS) for App Review (§2.1) and Beta App Review; document the self-hosted mail/workspace client & Admin-configured OIDC model in App Review Notes (§4.8).
2. **iOS CI & signing**: Provision separate App IDs and Provisioning Profiles for the main app, `UNNotificationServiceExtension`, and Share Extension with a shared App Group + Keychain Access Group; upload via `xcodebuild -exportArchive` (`destination=upload`) or `xcrun altool --upload-package` with an App Store Connect API `.p8` key (no EAS Submit).
3. **Android signing key (day-one decision)**: Generate an offline master Android keystore and import it into Google Play App Signing via **PEPK (`pepk.jar`)** before the first Play upload so Google Play and GitHub Releases APKs share one signature (avoiding Immich's 3-key split). Use an Organization Play account if available to avoid the personal account 12-tester / 14-day closed-test gate.
4. **Play Console permission hygiene**: Avoid `READ_MEDIA_*` (use Android Photo Picker), `CALL_PHONE` (use `ACTION_DIAL`), `READ_CONTACTS` (use Outpost Contacts + CardDAV / `ACTION_PICK`), and all SMS/Call Log permissions; only declare `FOREGROUND_SERVICE_*` if strictly required (with demo video ready).
5. **Android FOSS / F-Droid path**: Ship direct GitHub Releases APKs + Obtainium link immediately; if F-Droid / de-Googled support is in scope, isolate FCM behind an Expo Config Plugin Gradle flavor (`standard` vs `foss`) paired with UnifiedPush or push-disabled SSE, and evaluate **GitHub Releases + Obtainium** and **IzzyOnDroid / self-hosted F-Droid repo** before committing to F-Droid main repo's build-server maintenance and release lag.

### For #986 (OS Integration: Share Sheet, Share Links, Deep Links & Notification Routing)
1. **No arbitrary-domain Universal/App Links**: Do not design `/s/<token>` or arbitrary Instance links assuming iOS Universal Links or Android App Links will auto-open the app — both require compile-time domains and public well-known verification files.
2. **OAuth callback stays on `com.tumbleweedlabs.outpost:/oauth/callback`**: Use `ASWebAuthenticationSession` (iOS) and Android Custom Tabs (Android) with mandatory PKCE `S256` and `state` validation to neutralize Android custom-scheme hijacking ([RFC 8252 §7.1, §8.1](https://datatracker.ietf.org/doc/html/rfc8252)).
3. **Share Link & web-to-app handoff**: Pair a lightweight "Open in Outpost" custom-scheme button on `/s/<token>` and mobile web routes with Share Sheet URL intake and strict origin validation against the signed-in `Instance` before issuing authenticated API requests.
4. **Zero-content push hydration budget**: Keep the iOS `UNNotificationServiceExtension` lightweight native Swift (30s timeout, strict ~12–24 MB memory ceiling, shared Keychain token access) calling `GET /api/v1/push/notifications/{id}` (`internal/httpapi/webpush.go:190`) with a safe generic fallback in `serviceExtensionTimeWillExpire()`.
