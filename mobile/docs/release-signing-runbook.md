# Mobile Release & Signing Runbook

Maintainer guide for Outpost's dual mobile delivery channels — automated `main` dogfooding (`mobile-dogfood`) and formal `mobile-v*` public release candidates (`mobile-release`) — covering build numbers, credential inventories, least-privilege roles, rotation, emergency OTA-key replacement, Apple Review alignment, activation order, store track separation, local macOS command parity, and live post-merge rollout drills.

Outpost mobile builds never use Expo EAS. Both channels ship the single production-identity `Outpost` app (`com.tumbleweedlabs.outpost`) using revocable CI keys only: the offline Android PEPK master signing keystore never enters GitHub Secrets or CI, and promotion to public App Store or Google Play production stays manual.

---

## Delivery Channels & Track Separation

| Channel | Workflow | GitHub Environment | OTA (`OUTPOST_MOBILE_DOGFOOD_OTA`) | Build number parity | iOS export & TestFlight group | Android Google Play track |
| --- | --- | --- | --- | --- | --- | --- |
| **Daily-driver dogfood (`main`)** | `.github/workflows/mobile-dogfood.yml` | `mobile-dogfood` (branch-locked to `main`, no PR/fork access, no manual approval) | `1` (enabled; offline RSA-signed Protocol v1 via `https://updates.outpost.tumbleweedlabs.com`) | Even (`+0`) | `testFlightInternalTestingOnly`, `Dogfood` internal group | `internal` (Internal Testing) |
| **Formal releases (`mobile-v*`)** | `.github/workflows/mobile-release.yml` | `mobile-release` (required manual maintainer approval) | `0` (compiled out; no URL, no cert, no phone-home) | Odd (`+1`) | `app-store-connect`, `Release Candidates` internal group | Configured Closed Testing RC track (`vars.GOOGLE_PLAY_RELEASE_TRACK`, e.g. `alpha`; never `internal`, `beta`, or `production`) |
| **Local branch hacking** | Local `make dev` + Expo Metro | None | `0` (forbidden with `APP_VARIANT=development`) | Local | `Outpost Dev` (`com.tumbleweedlabs.outpost.dev`) | `Outpost Dev` (`com.tumbleweedlabs.outpost.dev`) |

### Apple App Review Guidelines & Public Shipping Boundary

Formal `mobile-v*` builds compile with `OUTPOST_MOBILE_DOGFOOD_OTA=0`, setting `updates.enabled: false`, `updates.checkAutomatically: "NEVER"`, and omitting both the update-server URL and the code-signing certificate. `mobile/scripts/check-prebuilt-manifest.mjs` verifies that none of those keys leak into native iOS `Expo.plist`, Android manifest/resources, or archived public config. This gives public App Store releases a self-contained, updater-free boundary aligned with [Apple App Review Guideline 2.5.2 (Software Requirements)](https://developer.apple.com/app-store/review/guidelines/#software-requirements) (which prohibits apps from downloading, installing, or executing code that introduces or changes features or functionality outside Apple's narrow exceptions).

Automated `main` dogfood builds export with `testFlightInternalTestingOnly` (preventing accidental App Store Review submission) and ship only to the internal `Dogfood` TestFlight group. Do not assume automatic immunity from Apple policy or automated binary scanning on TestFlight betas: under [Apple App Review Guideline 2.2 (Beta Testing)](https://developer.apple.com/app-store/review/guidelines/#beta-testing), TestFlight beta apps must still comply with the App Review Guidelines, so TestFlight Internal receives no policy exemption. Every build submitted for public App Store Review always comes from `mobile-release.yml` with OTA compiled out.

---

## 1-Second Channel-Interleaved Build Numbers

`mobile/scripts/compute-build-number.mjs` computes monotonic integers for both iOS `CFBundleVersion` and Android `versionCode` using a fixed Outpost epoch (`2025-01-01T00:00:00Z`) and channel parity:

```text
buildNumber = 40_000_000 + 2 * elapsedSeconds + parity
```

- `BUILD_NUMBER_BASE = 40_000_000` sits above legacy ~30M minute-resolution build numbers.
- `parity` is `0` (`--channel dogfood`, even) or `1` (`--channel release`, odd), so simultaneous or back-to-back `mobile-dogfood` and `mobile-release` builds in the same second never collide, with no external runtime dependency for formal releases.
- `MAX_BUILD_NUMBER = 2,100,000,000` enforces Google Play's 32-bit `versionCode` ceiling (~32.6 years of headroom past `2025-01-01`, through 2057) on both computed numbers and `OUTPOST_MOBILE_BUILD_NUMBER` overrides.
- `--min-build-number <int>` high-water floor: `mobile-dogfood.yml` passes the stored platform high-water build number from `GET /api/fingerprints`; if clock skew or retries produce a computed value `<= minBuildNumber`, the allocator advances to the next higher integer with matching channel parity. Stale `OUTPOST_MOBILE_BUILD_NUMBER` overrides (`<= minBuildNumber`) or wrong-parity overrides fail fast.
- Post-approval release allocation: `mobile-release.yml` validates any explicit `build_number` override and `vars.GOOGLE_PLAY_RELEASE_TRACK` fail-fast in `prepare`, then defers automatic odd build-number allocation to the post-approval `release-ios` and `release-android` jobs inside their serialized platform upload FIFO queues (`mobile-release-upload-ios` / `mobile-release-upload-android`, `queue: max`) behind a single `mobile-release` approval click so delayed maintainer approval never produces a stale build number.

---

## Credential Inventory & Trust Boundaries

Fixed app identities live in [`mobile/identity.manifest.json`](../identity.manifest.json) (`com.tumbleweedlabs.outpost`, `.notification-service`, `.share`, `.file-provider`, their `.dev` counterparts, App Groups, and Keychain Access Groups tied to `publisher.iosTeamId`). Do not change `publisher.iosTeamId` or Keychain Access Groups casually: moving iOS apps across Apple accounts can sign every User out ([ADR-0035](../../docs/adr/0035-mobile-apps-use-react-native-with-expo.md)).

### Offline Vault Only (Never in GitHub, CI, or Repo)

| Credential | Where it lives | Revocable? | Notes |
| --- | --- | --- | --- |
| **Android PEPK master signing keystore** | Offline encrypted vault + separate offline encrypted backup only | No (Google Play App Signing master key) | `release-android.sh` refuses to run if `ANDROID_PEPK_KEYSTORE*` or `ANDROID_MASTER_KEYSTORE*` env vars are set. |

### Repository Variables & Non-Mobile Repo Secrets (`tumbleweedlabs/outpost`)

| Name | Type | Purpose |
| --- | --- | --- |
| `APPLE_TEAM_ID` | Repository variable | 10-character Apple Developer Team ID |
| `GOOGLE_PLAY_RELEASE_TRACK` | Repository variable | Configured Google Play Closed Testing RC track for `mobile-release.yml` (e.g. `alpha`; never `internal`, `beta`, or `production`) |
| `OUTPOST_UPDATES_BASE_URL` | Repository variable (optional) | Defaults to `https://updates.outpost.tumbleweedlabs.com` |
| `ENABLE_VPS_EDGE_DEPLOY` | Repository variable (default off) | Gates `outpost-edge` dispatch from `ci.yml` (`'true'` to enable) |
| `ENABLE_UPDATES_RELEASE_DEPLOY` | Repository variable (default off) | Gates `updates-release` dispatch from `updates-release.yml` (`'true'` to enable) |
| `ENABLE_MOBILE_DOGFOOD` | Repository variable (default off) | Gates `mobile-dogfood.yml` live planning, OTA signing/publishing, and native builds (`'true'` to enable) |
| `OPS_DISPATCH_TOKEN` | Repository secret | Fine-grained PAT scoped to `contents: write` on private `tumbleweedlabs/outpost-ops` for `repository_dispatch`. Public `tumbleweedlabs/outpost` holds no VPS SSH keys, Coolify tokens, or VPS host secrets. |

### `mobile-dogfood` vs. `mobile-release` GitHub Environments

Keep `mobile-dogfood` (branch-locked to `main` only, no PR/fork access, no manual approval click) and `mobile-release` (required maintainer approval, tag-driven `mobile-v*`) isolated with separate revocable API credentials so a compromised dogfood key can be revoked without disrupting formal releases:

| Secret | `mobile-dogfood` (`main` only) | `mobile-release` (manual approval) | Least-privilege role / scope | Revocable? | Rotation impact on Users |
| --- | --- | --- | --- | --- | --- |
| `APPLE_DIST_CERT_P12_BASE64` + `APPLE_DIST_CERT_P12_PASSWORD` | Yes | Yes | Apple Distribution certificate (`.p12`, 1-year validity; imported into ephemeral per-run Keychain deleted on exit) | Yes | None |
| `APP_STORE_CONNECT_API_KEY_BASE64` + `APP_STORE_CONNECT_API_KEY_ID` + `APP_STORE_CONNECT_API_ISSUER_ID` | Yes (dedicated dogfood `.p8`) | Yes (separate release `.p8`) | **Admin** Team API Key role — Apple restricts `xcodebuild -exportArchive -allowProvisioningUpdates` cloud-managed distribution signing and automatic distribution profiles to `Admin` on Team Keys (`App Manager` fails with `Cloud signing permission error`); keep separate revocable keys per environment (never Account Holder; public App Store submission stays manual) | Yes (independently per environment) | None |
| `ANDROID_UPLOAD_KEYSTORE_BASE64` + `ANDROID_UPLOAD_KEY_ALIAS` + `ANDROID_UPLOAD_STORE_PASSWORD` + `ANDROID_UPLOAD_KEY_PASSWORD` | Yes | Yes | Google Play upload keystore only (never the PEPK master key) | Yes (Play Console upload key reset) | None — Google re-signs with PEPK master key |
| `GOOGLE_PLAY_SERVICE_ACCOUNT_JSON_BASE64` | Yes (dedicated dogfood service account) | Yes (separate release service account) | Google Play Console **Release apps to testing tracks** permission only (never **Release to production**, never financial/account admin) | Yes (independently per environment) | None |
| `ANDROID_GOOGLE_SERVICES_JSON_BASE64` | Yes | Yes | Firebase `google-services.json` app config for FCM | Re-downloadable | None |
| `OUTPOST_OTA_SIGNING_PRIVATE_KEY_PEM` | Yes (dogfood only) | Never | Offline RSA-2048/4096 private key PEM signing Expo Updates Protocol v1 manifests (`keyid="main"`, `alg="rsa-v1_5-sha256"`). Never touches the VPS or git. | Yes (see [Emergency OTA-Key Replacement](#emergency-ota-key-replacement)) | New native dogfood install required after cert swap |
| `OUTPOST_UPDATES_PUBLISH_TOKEN` | Yes (dogfood only) | Never | Bearer token authenticating `POST /api/publish`, `/api/fingerprints`, and `/api/delivery-state` on `updates.outpost.tumbleweedlabs.com` | Yes (rotate in Coolify + `mobile-dogfood`) | None |

**Boundary with the `Push Relay`:** Apple APNs `.p8` push keys and Firebase server-side FCM credentials belong only to the `Push Relay` (`https://push.outpost.tumbleweedlabs.com`) and its separate `push-relay-deploy` GitHub Environment. Never place APNs or FCM server keys into `mobile-dogfood` or `mobile-release`.

---

## Automated Pipelines Overview

### `mobile-dogfood` (`main` continuous delivery & 60-day renewal)

Triggered on `CI` `workflow_run` completion for `main`, weekly Monday `13:00 UTC` `schedule`, or manual `workflow_dispatch` (`force_native`, `force_ota`, `candidate_sha`, `dry_run`), serialized under `mobile-dogfood-main` (`queue: max`):

1. **Trust & substantive-CI check (`select`):** Verifies canonical `tumbleweedlabs/outpost` non-fork repo, `vars.ENABLE_MOBILE_DOGFOOD == 'true'`, `event == push`, `head_branch == main`, and queries GitHub Actions jobs for that exact `CI` run attempt to confirm `plan`, `all-go`, `all-contract`, and substantive jobs (`build-binaries`, `go-vet`, `mobile-checks`, `mobile-integration`, `mobile-unit`) succeeded (ignoring unrelated `report-main-flakes` or `vps-edge-*` failures and rejecting docs-only runs as proof of earlier code). Checks out the exact verified `main` SHA.
2. **Fingerprint & cumulative diff planning (`plan` in `mobile-dogfood`):** Runs `mobile/scripts/compute-fingerprint.mjs --platform all --profile dogfood` (using shared `mobile/fingerprint.config.js`), queries `GET /api/fingerprints` and `GET /api/delivery-state`, evaluates per-platform cumulative changed paths against `lastDeliveredGitSha` (failing closed on diff errors), and routes each platform:
   - **Unchanged fingerprint (`publish-ota` on `ubuntu-latest`):** runs `npx expo export`, signs exact Protocol v1 manifest bytes offline with `OUTPOST_OTA_SIGNING_PRIVATE_KEY_PEM` (`mobile/scripts/ota-signer.mjs`), and publishes via `POST /api/publish` with `Idempotency-Key` and monotonic `publishSequence`. `force_ota` never bypasses fingerprint compatibility.
   - **Changed/missing fingerprint, `force_native`, or 60-day renewal (`uploadedAt >= 60 days`):** computes an even dogfood build number above `--min-build-number`, builds signed iOS (`macos-26`, `testFlightInternalTestingOnly`, `Dogfood` group) and/or Android (`ubuntu-latest`, `internal` track) binaries (skipping redundant Maestro E2E on `main` CD), verifies exact archived native `EXUpdatesRuntimeVersion` fingerprint parity before upload, and registers via `PUT /api/fingerprints/{platform}` only after store upload succeeds.

### `mobile-release` (`mobile-v*` formal release candidates)

Pushing a `mobile-vX.Y.Z` tag (or running `.github/workflows/mobile-release.yml` via `workflow_dispatch`, dry-run by default) runs two phases:

1. **Pre-signing gates (no signing secrets exposed):**
   - Validates tag, version match against `mobile/package.json`, and any explicit odd `build_number` override.
   - Runs `make ci-mobile-checks` (`tsc`, ESLint, `jest-expo`, identity manifest config matrix, mobile SPDX license check) and `make check-vulns`.
   - Runs all 7 Swift native test packages (`outpost-push`, `outpost-auth-store`, `outpost-tus`, `outpost-share`, `outpost-file-provider`, `outpost-background-refresh`, `outpost-build-provenance`) on `macos-26` and all 7 Android Gradle JVM test modules on `ubuntu-latest`.
   - Runs `mobile/scripts/check-prebuilt-manifest.mjs` with `OUTPOST_MOBILE_DOGFOOD_OTA=0` and `OUTPOST_REQUIRE_TEAM_ID=1` on both platforms — verifying no OTA leakage into native `Expo.plist` / Android manifests / archived public config, no banned Android permissions, `OutpostFirebaseMessagingService` priority `0`, Firebase config presence, allowed `UIBackgroundModes`, and App Group / Keychain Access Group parity across all enabled targets.
   - Runs the live TLS Node integration suite (`npm --prefix mobile run test:integration`), the `ADR-0037` app-edge compatibility check (`scripts/test-mobile-compat.sh --edge app`), and Maestro E2E on both Android KVM and iOS Simulator (unless `skip_e2e=true` on manual dispatch).
2. **Manual approval gate (`mobile-release` Environment) & signing/upload:**
   - Before approving, confirm all pre-signing gates passed, `mobile-vX.Y.Z` matches `mobile/package.json` and [`mobile/CHANGELOG.md`](../CHANGELOG.md), and the tagged commit is the intended `main` commit. (`prepare` already validated `vars.GOOGLE_PLAY_RELEASE_TRACK` fail-fast before pre-signing checks.)
   - One approval click on `mobile-release` releases both `release-ios` and `release-android`, each allocating an odd release build number (or honoring the validated `build_number` override) post-approval inside its serialized platform upload queue (`mobile-release-upload-ios` / `mobile-release-upload-android`, `queue: max`):
     - `release-ios` runs `mobile/scripts/release-ios.sh --channel release --testflight-group "Release Candidates"` (`OUTPOST_MOBILE_DOGFOOD_OTA=0`, `app-store-connect` export, ephemeral Keychain deleted on exit).
     - `release-android` runs `mobile/scripts/release-android.sh` (`OUTPOST_MOBILE_DOGFOOD_OTA=0`, upload keystore only, configured Closed Testing RC track in `vars.GOOGLE_PLAY_RELEASE_TRACK`, preserving `completed|draft` status).
   - Neither job creates a GitHub Release; `.github/workflows/publish-release.yml` rejects non-`v*` tags.
   - **Post-App-Store-approval marketing version bump:** After a formal `mobile-vX.Y.Z` release is approved on the App Store, bump `"version"` in [`mobile/package.json`](../package.json) on `main` (for example `0.1.0` → `0.1.1` or `0.2.0`) so subsequent `mobile-dogfood` iOS uploads and 60-day TestFlight renewals never hit Apple's `ITMS-90062` duplicate-marketing-version rejection.

---

## Store Console Track Separation Audit (Mandatory Before Activation)

Because `mobile-dogfood` and `mobile-release` share the same production bundle ID (`com.tumbleweedlabs.outpost`) and monotonic 1-second build numbers, a newer `mobile-v*` RC build has a higher build number than an older dogfood binary. If a daily-driver dogfood phone is subscribed to an RC track, TestFlight or Google Play will overwrite the OTA-enabled dogfood app with an OTA-disabled release candidate.

### App Store Connect audit

Follow Apple's [Add internal testers](https://developer.apple.com/help/app-store-connect/test-a-beta-version/add-internal-testers/) documentation when configuring internal TestFlight groups:

1. Open App Store Connect → **Outpost** → **TestFlight**.
2. Inspect every internal testing group — especially Apple's built-in `App Store Connect Users` internal group, which Apple creates automatically with automatic distribution enabled for App Store Connect account holders and team members.
3. Disable **Enable Automatic Distribution** on `App Store Connect Users` and on every custom internal group so uploaded builds are never pushed across channels automatically. If App Store Connect does not let you change the automatic-distribution toggle on an existing custom internal group after creation, recreate that group with automatic distribution unchecked and move testers to the new group.
4. Maintain two separate Internal Beta Groups (both with automatic distribution disabled):
   - **`Dogfood`** — receives `mobile-dogfood.yml` (`testFlightInternalTestingOnly`) builds via `mobile/scripts/assign-testflight-group.mjs`. Add your daily-driver dogfood Apple ID(s) here.
   - **`Release Candidates`** — receives `mobile-release.yml` (`app-store-connect`, OTA disabled) builds. Keep daily-driver dogfood phones out of `Release Candidates` (use a separate review device or switch groups intentionally only during RC sign-off).
5. On daily-driver iPhones and iPads, open the **TestFlight** app → **Outpost** and turn off **Automatic Updates** as an extra safeguard against unintended cross-track native installs.

### Google Play Console audit

1. Open Google Play Console → **Outpost** → **Testing**.
2. Reserve **Internal testing (`internal`)** for `mobile-dogfood.yml` (`OUTPOST_MOBILE_DOGFOOD_OTA=1`). Add daily-driver Android dogfood accounts to `internal` testers only.
3. Configure a dedicated **Closed testing** track (for example `alpha`, matching repository variable `GOOGLE_PLAY_RELEASE_TRACK`) for formal `mobile-v*` builds (`mobile-release.yml`, `OUTPOST_MOBILE_DOGFOOD_OTA=0`). Keep daily-driver dogfood Google accounts out of the Closed Testing RC track.

---

## Operator Activation Order (One-Time Rollout Bootstrap)

Execute these three phases in order so no live workflow dispatches into a missing receiver or builds without the production public OTA certificate:

1. **Land private `tumbleweedlabs/outpost-ops` receivers and VPS `outpost-updates` hosting first:**
   - Merge the Spec #1530 `outpost-ops` changes (`outpost-edge`, `updates-release`, `vps-backup db-snapshot`, `rollback-vps`, and `outpost-release` updates) onto private `tumbleweedlabs/outpost-ops` `main`.
   - Provision DNS for `updates.outpost.tumbleweedlabs.com` via DreamHost DNS and pass Drill 1 below (verifying all three DreamHost authoritative nameservers `ns1`–`ns3` and public resolvers before enabling Coolify/Traefik ACME TLS).
   - Deploy the `outpost-updates` Coolify service in the `Outpost` project with its persistent volume (`/var/lib/outpost-updates`), mounted read-only production public `certificate.pem` (`OUTPOST_UPDATES_CERT_FILE`), Bearer publish token (`OUTPOST_UPDATES_PUBLISH_TOKEN` or `*_FILE`), and external Traefik/Coolify `/healthz` HTTP probe (remember `scratch` has no `curl`/`wget`).
   - Configure `OPS_DISPATCH_TOKEN` in `tumbleweedlabs/outpost` repository secrets.
2. **Generate and commit the production public OTA certificate and configure Environments:**
   - Generate the offline RSA keypair outside the git checkout (`mktemp -d`) and issue a self-signed leaf X.509 code-signing certificate carrying `CA:FALSE`, `digitalSignature`, and `codeSigning` extensions (required by both `mobile/plugins/with-outpost-build-provenance.js` and `internal/updates/crypto.go`):
     ```sh
     KEYDIR=$(mktemp -d)
     openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048 -out "$KEYDIR/ota-private-key.pem"
     openssl req -new -x509 \
       -key "$KEYDIR/ota-private-key.pem" \
       -out mobile/certs/certificate.pem \
       -days 3650 \
       -subj "/CN=Outpost Mobile Dogfood OTA" \
       -addext "basicConstraints=critical,CA:FALSE" \
       -addext "keyUsage=critical,digitalSignature" \
       -addext "extendedKeyUsage=critical,codeSigning"
     openssl x509 -in mobile/certs/certificate.pem -noout -ext basicConstraints,keyUsage,extendedKeyUsage
     ```
     Confirm the verification command prints `CA:FALSE`, `Digital Signature`, and `Code Signing`.
   - Store `$KEYDIR/ota-private-key.pem` in your encrypted password vault and as `OUTPOST_OTA_SIGNING_PRIVATE_KEY_PEM` in the branch-locked `main`-only `mobile-dogfood` GitHub Environment, then delete the temporary directory (`rm -rf -- "$KEYDIR"`). Never write or commit the private key inside the git checkout (note `mobile/certs/test-certificate.pem` is a test fixture rejected at the production default path).
   - Mount the exact same public `certificate.pem` on the `outpost-updates` Coolify service.
   - Commit `mobile/certs/certificate.pem` to `tumbleweedlabs/outpost` `main`.
   - Create and populate the branch-locked `main`-only `mobile-dogfood` Environment (separate ASC `.p8`, separate Play service account, upload keystore, Apple Dist `.p12`, Firebase config, `OUTPOST_OTA_SIGNING_PRIVATE_KEY_PEM`, `OUTPOST_UPDATES_PUBLISH_TOKEN`), confirm `mobile-release` Environment secrets and `vars.APPLE_TEAM_ID` / `vars.GOOGLE_PLAY_RELEASE_TRACK`, and finish the App Store Connect + Google Play Console track audit above.
3. **Enable the three independent default-off activation switches in order:**
   - Set repository variable `ENABLE_VPS_EDGE_DEPLOY=true` → run and pass Drill 2 (live VPS `:edge` deploy + rollback).
   - Set repository variable `ENABLE_UPDATES_RELEASE_DEPLOY=true` → tag and push a new non-prerelease `updates-vX.Y.Z` tag (for example `updates-v1.0.0`) so `publish == 'true'` and `move_latest == 'true'` trigger the `updates-release` dispatch to `tumbleweedlabs/outpost-ops` and verify Coolify upgrades `updates.outpost.tumbleweedlabs.com` cleanly. (Dry runs, prereleases, and older tags never dispatch.)
   - Set repository variable `ENABLE_MOBILE_DOGFOOD=true` → trigger initial native builds via `gh workflow run mobile-dogfood.yml --ref main -f force_native=both`, then run and pass Drills 3, 4, and 5 below.

---

## Credential Rotation & Separate Revocation

### Annual Apple Distribution Certificate Renewal

Apple Distribution certificates expire one year from creation. Set a calendar reminder 30 days before expiry.

1. **Generate a CSR** on macOS via Keychain Access (**Certificate Assistant → Request a Certificate From a Certificate Authority → Save to disk**) or OpenSSL (`openssl req -new -newkey rsa:2048 -nodes -keyout apple-dist.key -out apple-dist.csr`).
2. **Issue the new certificate** in the Apple Developer portal (**Certificates → `+` → Apple Distribution**), upload the CSR, and download the `.cer`.
3. **Export a password-protected `.p12`** and base64-encode without line wraps (`base64 -i apple-dist.p12 | tr -d '\n'`).
4. **Update both `mobile-dogfood` and `mobile-release` Environment secrets** (`APPLE_DIST_CERT_P12_BASE64` and `APPLE_DIST_CERT_P12_PASSWORD`).
5. **Verify before revoking the old certificate:** run `dry_run=true` on `mobile-dogfood.yml` and `sign_only=true` on `mobile-release.yml` to confirm all enabled targets sign cleanly.
6. **Clean up:** revoke the superseded certificate in the Apple Developer portal and delete temporary local `.csr`, `.cer`, `.key`, and `.p12` files.

**User impact:** None.

### Rotating App Store Connect API `.p8` Keys (Separate per Environment)

`mobile-dogfood` and `mobile-release` use separate App Store Connect API `.p8` keys so either can be revoked without breaking the other:

1. In App Store Connect (**Users and Access → Integrations → App Store Connect API → Keys**), generate a replacement Team API key with the **Admin** role (Apple requires `Admin` on Team Keys for `xcodebuild -exportArchive -allowProvisioningUpdates` cloud-managed distribution signing and automatic distribution provisioning; `App Manager` fails with `Cloud signing permission error` — keep separate revocable keys per environment and never use an Account Holder key).
2. Download the `.p8` immediately (one-time download) and record Key ID and Issuer ID.
3. Update `APP_STORE_CONNECT_API_KEY_BASE64`, `APP_STORE_CONNECT_API_KEY_ID`, and `APP_STORE_CONNECT_API_ISSUER_ID` in the target Environment (`mobile-dogfood` or `mobile-release`).
4. Verify before revoking the old key: run `mobile-release.yml` with `sign_only=true` (or `mobile-dogfood.yml` with `dry_run=true`) to confirm `-allowProvisioningUpdates` succeeds with the new `.p8`.
5. Revoke the old key in App Store Connect and delete the local `.p8` file after vaulting.

**User impact:** None.

### Rotating the Google Play Upload Keystore & Service Accounts

Because Google Play App Signing owns the production signing key (enrolled from our offline PEPK master keystore), rotating the upload key or service account has no user impact.

#### Google Play upload keystore rotation (shared across both Environments)

1. Generate a new upload keystore locally:
   ```sh
   keytool -genkeypair -v \
     -storetype PKCS12 \
     -keystore outpost-play-upload-new.p12 \
     -alias upload \
     -keyalg RSA -keysize 2048 \
     -validity 10000
   ```
2. Export the PEM public certificate:
   ```sh
   keytool -export -rfc \
     -keystore outpost-play-upload-new.p12 \
     -alias upload \
     -file outpost-play-upload-new.pem
   ```
3. In Google Play Console (**Test and release → Setup → App signing → Request upload key reset**), upload `outpost-play-upload-new.pem`.
4. **Wait for Google's activation window** (typically 48 hours after approval). Do not cut an Android dogfood or formal release while the reset is pending (pause `ENABLE_MOBILE_DOGFOOD=false` if needed during the window).
5. Base64-encode (`base64 -i outpost-play-upload-new.p12 | tr -d '\n'`) and update `ANDROID_UPLOAD_KEYSTORE_BASE64`, `ANDROID_UPLOAD_KEY_ALIAS`, `ANDROID_UPLOAD_STORE_PASSWORD`, and `ANDROID_UPLOAD_KEY_PASSWORD` in both `mobile-dogfood` and `mobile-release`.
6. Verify an upload, then archive/destroy the old upload keystore and remove temporary local copies.

#### Google Play Developer API service account rotation (separate per Environment)

1. In Google Cloud Console (**IAM & Admin → Service Accounts**), create a new JSON key for the target service account (`mobile-dogfood` or `mobile-release`, scoped in Play Console to **Release apps to testing tracks** only).
2. Replace `GOOGLE_PLAY_SERVICE_ACCOUNT_JSON_BASE64` in that GitHub Environment only.
3. Verify an upload, then delete the old JSON key in Google Cloud IAM and remove the local copy.

### Rotating `OUTPOST_UPDATES_PUBLISH_TOKEN`

1. Generate a new high-entropy random token (for example `openssl rand -hex 32`).
2. Update `OUTPOST_UPDATES_PUBLISH_TOKEN` (or the mounted token file) on the `outpost-updates` Coolify service and restart it.
3. Immediately update `OUTPOST_UPDATES_PUBLISH_TOKEN` in the `mobile-dogfood` GitHub Environment.
4. Verify authenticated `GET /api/fingerprints` succeeds with the new token and returns `401` with the old token.

### Emergency OTA-Key Replacement

Run this procedure immediately if `OUTPOST_OTA_SIGNING_PRIVATE_KEY_PEM` is suspected exposed or needs emergency rotation:

1. **Freeze automated dogfood publishing:** set repository variable `ENABLE_MOBILE_DOGFOOD=false`. If exposure could also include the publish token, rotate `OUTPOST_UPDATES_PUBLISH_TOKEN` on Coolify and in `mobile-dogfood` at the same time.
2. **Generate a new offline RSA keypair outside the git checkout and issue a leaf X.509 code-signing certificate:**
   ```sh
   KEYDIR=$(mktemp -d)
   openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048 -out "$KEYDIR/ota-private-key-new.pem"
   openssl req -new -x509 \
     -key "$KEYDIR/ota-private-key-new.pem" \
     -out mobile/certs/certificate.pem \
     -days 3650 \
     -subj "/CN=Outpost Mobile Dogfood OTA" \
     -addext "basicConstraints=critical,CA:FALSE" \
     -addext "keyUsage=critical,digitalSignature" \
     -addext "extendedKeyUsage=critical,codeSigning"
   openssl x509 -in mobile/certs/certificate.pem -noout -ext basicConstraints,keyUsage,extendedKeyUsage
   ```
   Confirm the verification output includes `CA:FALSE`, `Digital Signature`, and `Code Signing`.
3. **Update `outpost-updates` on the VPS immediately:** replace the mounted public `certificate.pem` (`OUTPOST_UPDATES_CERT_FILE`) in the Coolify service and restart/redeploy `outpost-updates`. From this moment on, `POST /api/publish` rejects any manifest signed by the compromised old key.
4. **Update `mobile-dogfood` Environment secret:** replace `OUTPOST_OTA_SIGNING_PRIVATE_KEY_PEM` with `$KEYDIR/ota-private-key-new.pem`, store it in your encrypted vault, and delete the temp directory (`rm -rf -- "$KEYDIR"`).
5. **Commit the new `mobile/certs/certificate.pem` to `main`:** because `mobile/fingerprint.config.js` hashes the active public certificate (`outpostCodeSigningCertificate`), committing the new `certificate.pem` automatically bumps both iOS and Android `@expo/fingerprint` runtime versions — no manual `native-compat.json` edit is required for cert rotation.
6. **Re-enable and cut fresh native dogfood builds:** once the commit is green on `main`, set `ENABLE_MOBILE_DOGFOOD=true` and run:
   ```sh
   gh workflow run mobile-dogfood.yml --ref main -f force_native=both
   ```
   (Do not wait for an automatic `workflow_run` trigger — the merge commit's CI run already skipped `mobile-dogfood.yml` while `ENABLE_MOBILE_DOGFOOD` was `false`.) CI builds new signed iOS (`Dogfood`) and Android (`internal`) binaries embedding the new `certificate.pem`, verifies archived native runtime fingerprint parity, and registers the new fingerprints with `/api/fingerprints/{platform}`.
7. **Update phones and retire the old key:** install the new TestFlight `Dogfood` and Play `internal` native builds on daily-driver phones, verify a follow-up OTA (`gh workflow run mobile-dogfood.yml --ref main -f force_ota=true`) downloads and applies cleanly under the new certificate, and permanently destroy the compromised old private key. Phones still running the previous native binary ignore manifests under the new runtime fingerprint and cannot receive new publishes from the old key once Step 3 completes.

---

## Offline Custody of the Android PEPK Master Keystore

The Android master signing key is generated once offline and enrolled in Google Play App Signing using Google's `pepk.jar` tool. Keeping custody of this key preserves the ability to sign matching non-Play builds if ever needed later ([ADR-0035](../../docs/adr/0035-mobile-apps-use-react-native-with-expo.md)), while day-to-day CI uses only the revocable upload key.

### Enrollment summary (one-time)

1. Generate the master keystore on a trusted local machine with strong random store and key passwords (RSA 2048-bit or 4096-bit, validity 25+ years).
2. Record the keystore password, key alias, key password, and SHA-256 certificate fingerprint (`keytool -list -v -keystore <master-keystore>`) in your encrypted vault.
3. Run Google's official `pepk.jar` (downloaded from Google Play Console's **App signing** page) with the Play Console encryption flags to produce the encrypted zip, and upload that zip in Play Console.
4. Never upload the raw master keystore to Play Console, GitHub, cloud storage, or any CI system.

### Custody rules

- **Offline only:** Never add the master keystore to GitHub Secrets, commit it to git, place it in `mobile/`, or mount it on a CI runner.
- **Two independent encrypted copies:** Keep one copy in your primary encrypted vault and a second copy on an encrypted offline medium (such as an encrypted USB drive) in a separate physical location.
- **Keep passwords and fingerprint with the vault entry:** Losing either the keystore file or its passwords permanently breaks signing with the master key.
- **Annual integrity check:** Once a year (alongside Apple Distribution cert renewal), verify from an encrypted backup copy on a clean local machine that `keytool -list -v` opens the keystore cleanly and prints the exact recorded SHA-256 fingerprint, then wipe the temporary decrypted file.

---

## Local macOS Release Command Parity

Every step in `.github/workflows/mobile-release.yml` and `.github/workflows/mobile-dogfood.yml` can be run locally from a macOS workstation without GitHub Actions or Expo EAS.

### Prerequisites

- macOS with Xcode matching the CI runner (`macos-26` Xcode 26 / Swift 6.2+), CocoaPods, JDK 17+, Android SDK/NDK, and Node matching [`.node-version`](../../.node-version).
- `publisher.iosTeamId` set in [`mobile/identity.manifest.json`](../identity.manifest.json) (or `APPLE_TEAM_ID` exported in your shell).
- Local paths or environment variables for your Apple Distribution `.p12`, App Store Connect `.p8`, Google Play upload keystore, Play Developer API service account JSON, and Firebase `google-services.json` (kept outside the git checkout).

### Step-by-step local formal release run (`release` channel)

1. **Compute the shared odd monotonic build number** (keep the same number for both iOS and Android in a paired release):
   ```sh
   export OUTPOST_MOBILE_BUILD_NUMBER="$(node mobile/scripts/compute-build-number.mjs --channel release)"
   echo "Build number: $OUTPOST_MOBILE_BUILD_NUMBER"
   ```
2. **Run pre-signing checks** (or `make pre-mobile-release` to run JS checks, vulns, all Swift packages, prebuilt manifest guard, live TLS integration, `ADR-0037` compat, and iOS Simulator Maestro E2E in one command):
   ```sh
   make ci-mobile-checks
   make check-vulns
   for pkg in outpost-push outpost-auth-store outpost-tus outpost-share outpost-file-provider outpost-background-refresh outpost-build-provenance; do
     swift test --package-path "mobile/modules/$pkg/ios"
   done
   npm --prefix mobile run test:integration
   scripts/test-mobile-compat.sh --edge app
   ```
3. **Build, verify native manifests, sign, and upload iOS (`Release Candidates`):**
   - Keep `iosNotificationFiltering: false` (default — do not pass `OUTPOST_ENABLE_IOS_NOTIFICATION_FILTERING=1`): Apple declined request `28HV8QA45M` (`com.apple.developer.usernotifications.filtering`), and standard zero-content `OutpostNotificationService` hydration works in full without it. Only `V4FM4KPRF5` (`iosMailClient`) gates `1.0.0`.
   ```sh
   OUTPOST_MOBILE_DOGFOOD_OTA=0 OUTPOST_REQUIRE_TEAM_ID=1 \
     mobile/scripts/release-ios.sh --channel release --testflight-group "Release Candidates"
   ```
4. **Build, verify native manifests, sign, and upload Android (Closed Testing RC track):**
   ```sh
   OUTPOST_MOBILE_DOGFOOD_OTA=0 \
     GOOGLE_PLAY_RELEASE_TRACK=alpha GOOGLE_PLAY_TRACK=alpha \
     mobile/scripts/release-android.sh
   ```

### Local dogfood dry-run commands (`dogfood` channel)

Compute the dogfood fingerprints once, then run iOS and Android separately (`--dry-run` builds, verifies archived fingerprint parity, and signs without uploading):

```sh
FINGERPRINTS="$(APP_VARIANT=production OUTPOST_MOBILE_DOGFOOD_OTA=1 OUTPOST_MOBILE_BUILD_CHANNEL=dogfood \
  OUTPOST_MOBILE_GIT_SHA="$(git rev-parse HEAD)" \
  node mobile/scripts/compute-fingerprint.mjs --platform all --profile dogfood --json)"
IOS_FP="$(jq -er '.platforms.ios.hash' <<<"$FINGERPRINTS")"
ANDROID_FP="$(jq -er '.platforms.android.hash' <<<"$FINGERPRINTS")"

# iOS dogfood dry-run
APP_VARIANT=production OUTPOST_MOBILE_DOGFOOD_OTA=1 OUTPOST_MOBILE_BUILD_CHANNEL=dogfood \
  OUTPOST_MOBILE_GIT_SHA="$(git rev-parse HEAD)" OUTPOST_REQUIRE_TEAM_ID=1 \
  mobile/scripts/release-ios.sh --dry-run --channel dogfood --testflight-group Dogfood \
    --expected-runtime-version "$IOS_FP"

# Android dogfood dry-run
APP_VARIANT=production OUTPOST_MOBILE_DOGFOOD_OTA=1 OUTPOST_MOBILE_BUILD_CHANNEL=dogfood \
  OUTPOST_MOBILE_GIT_SHA="$(git rev-parse HEAD)" \
  OUTPOST_MOBILE_EXPECTED_RUNTIME_VERSION="$ANDROID_FP" \
  GOOGLE_PLAY_TRACK=internal \
  mobile/scripts/release-android.sh --dry-run
```

Check the top of `mobile/scripts/release-ios.sh` and `mobile/scripts/release-android.sh` for all supported flags and environment variables.

---

## Operator Pass/Fail Verification Checklist (Post-Merge Live Rollout & Failure Drills)

Run every drill in order after merging Spec #1530 and completing the activation sequence above. Record dates, commits, and PASS/FAIL outcomes in the table at the end.

### Drill 1 — DreamHost Authoritative DNS (`ns1`–`ns3`) & `outpost-updates` Bootstrap (Before ACME)

Run **before** enabling Coolify/Traefik ACME TLS routing for `updates.outpost.tumbleweedlabs.com`:

```sh
for ns in ns1.dreamhost.com ns2.dreamhost.com ns3.dreamhost.com 1.1.1.1 8.8.8.8; do
  echo "=== $ns ==="
  dig +short "@$ns" updates.outpost.tumbleweedlabs.com A
done
```

After all five resolvers match the VPS IP, enable Coolify/Traefik TLS routing and verify both unauthenticated and authenticated live endpoints:

```sh
curl -fsS https://updates.outpost.tumbleweedlabs.com/healthz
curl -si \
  -H 'expo-protocol-version: 1' \
  -H 'expo-platform: ios' \
  -H 'expo-runtime-version: probe-0' \
  https://updates.outpost.tumbleweedlabs.com/api/manifest
curl -s -o /dev/null -w '%{http_code}\n' https://updates.outpost.tumbleweedlabs.com/api/fingerprints
curl -fsS -H "Authorization: Bearer $OUTPOST_UPDATES_PUBLISH_TOKEN" \
  https://updates.outpost.tumbleweedlabs.com/api/fingerprints
```

- [ ] **PASS:** `ns1.dreamhost.com`, `ns2.dreamhost.com`, `ns3.dreamhost.com`, `1.1.1.1`, and `8.8.8.8` all return the exact DreamHost VPS IP before ACME is enabled.
- [ ] **PASS:** `GET /healthz` returns `200 OK` over valid HTTPS (and Coolify external HTTP `/healthz` probe is green; no in-container `curl`/`wget` healthcheck configured).
- [ ] **PASS:** Unauthenticated `GET /api/manifest` returns `HTTP/2 204` with `expo-protocol-version: 1`, empty body, and no `Content-Type` header.
- [ ] **PASS:** Unauthenticated `GET /api/fingerprints` returns `401`, and the authenticated Bearer `GET /api/fingerprints` returns `200`.

### Drill 2 — Live VPS `:edge` Deploy, Online Snapshot Duration, `/api/v1/meta`, and Live Rollback

1. Enable `ENABLE_VPS_EDGE_DEPLOY=true` and merge a small server/web change to `main`.
2. Watch `vps-edge-build` and `vps-edge-promote` in `tumbleweedlabs/outpost` and `outpost-edge` in `tumbleweedlabs/outpost-ops`.
3. Inspect the live VPS:
   - Check `outpost-edge` logs for online `vps-backup db-snapshot` duration, no extra container stop, `0700`/`0600` permissions in `~/outpost-backups-edge/<volume>/`, no leftover temp files in `/var/lib/outpost`, and untouched `~/outpost-backups/<volume>/` full-volume archives.
   - Check `curl -fsS https://<vps-host>/api/v1/meta` and **Admin → System** in the browser.
4. Run the live rollback drill via `rollback-vps` in `tumbleweedlabs/outpost-ops` targeting the prior `:edge-<prev-sha>` or `v*` tag (and test a verified `outpost backup` `.tar.gz` SQLite restore if rolling across a migration), then roll forward again to `:edge-<short-sha>`.

- [ ] **PASS:** Post-CI `:edge-<short-sha>` assembly + VPS deploy completes within ~2–3 minutes on warm cache.
- [ ] **PASS:** Online `vps-backup db-snapshot` completes in ~2–10 seconds with no extra container stop, leaves no temp files in `/var/lib/outpost`, and does not touch `~/outpost-backups/<volume>/`.
- [ ] **PASS:** `GET /api/v1/meta` reports exact `0.0.0-dev.<short-sha>` and **Admin → System** renders `v0.0.0-dev.<short-sha>`.
- [ ] **PASS:** Live `rollback-vps` repoints `:vps`, Coolify swaps cleanly, `/api/v1/meta` reports the rolled-back version, and rolling forward restores `0.0.0-dev.<short-sha>`.

### Drill 3 — Initial iOS + Android Native Dogfood Installs & In-Place Continuity

1. Enable `ENABLE_MOBILE_DOGFOOD=true` and cut the initial signed native dogfood builds (TestFlight `Dogfood` group + Google Play `internal` track).
2. Install over the existing production `Outpost` (`com.tumbleweedlabs.outpost`) app on your daily-driver iPhone/iPad and Android phone.

- [ ] **PASS:** Only one `Outpost` app icon is needed for daily use (no `Outpost Dev` required).
- [ ] **PASS:** Existing Keychain / Keystore credentials remain signed in without re-authentication, and local SQLite data stays intact.
- [ ] **PASS:** `Push Relay` notifications arrive normally on both iOS and Android.
- [ ] **PASS:** System Share Sheet and native Files app integration (`OutpostFileProvider` on iOS, `OutpostDocumentsProvider` on Android) continue working in place.
- [ ] **PASS:** **User Settings → App version** displays native marketing version, even dogfood build number, embedded native commit SHA, update ID `"Embedded"`, runtime fingerprint prefix, and `"Check for update"` button; `GET /api/fingerprints` records matching `ios` and `android` fingerprints and `uploadedAt` timestamps.

### Drill 4 — Live Pure-JS OTA Rollout (Track 4 `#1510`, Toast Stack Cap)

1. Merge Track 4 ([`#1510`](https://github.com/tumbleweedlabs/outpost/issues/1510), Limit global toast stack to max 2 visible toasts) to `main`.
2. Observe `mobile-dogfood.yml` routing both platforms through `publish-ota` on `ubuntu-latest` (no native builds).
3. Open or foreground-resume `Outpost` on iOS and Android (testing with **App Lock** and an unsaved draft first to confirm reload safety, then tapping `"Update ready — Tap to reload"`).

- [ ] **PASS:** Signed OTA bundles publish to `https://updates.outpost.tumbleweedlabs.com` within ~2–3 minutes of `CI` completion.
- [ ] **PASS:** The update downloads silently in the background, respects **App Lock**, auth screens, and unsaved editor drafts, and presents `"Update ready — Tap to reload"`.
- [ ] **PASS:** After reloading, **User Settings → App version** displays distinct embedded native commit SHA (Drill 3 SHA) and live OTA commit SHA (`#1510` merge SHA), plus a copyable UUID update ID (replacing `"Embedded"`), and the toast stack cap behavior from `#1510` is live on device.

### Drill 5 — Deliberate Failed-Boot Crash-Rollback Drill on Device

Run this drill on one physical dogfood phone (for example `PLATFORM=ios`) from a clean local `main` checkout without pushing any broken commit:

1. **Read the active runtime fingerprint and next `publishSequence`:**
   ```sh
   PLATFORM=ios
   RUNTIME_VERSION="$(curl -fsS -H "Authorization: Bearer $OUTPOST_UPDATES_PUBLISH_TOKEN" \
     "https://updates.outpost.tumbleweedlabs.com/api/fingerprints/$PLATFORM" | jq -er '.fingerprint')"
   NEXT_SEQ="$(curl -fsS -H "Authorization: Bearer $OUTPOST_UPDATES_PUBLISH_TOKEN" \
     "https://updates.outpost.tumbleweedlabs.com/api/delivery-state/$PLATFORM" | jq -er '(.deliverySequence // 0) + 1')"
   ```
2. **Export a local throw-on-boot JS bundle** (temporarily add `throw new Error('drill5-boot-crash');` at the top of `mobile/app/_layout.tsx`, export, and revert immediately):
   ```sh
   EXPORT_DIR=$(mktemp -d)
   # Add `throw new Error('drill5-boot-crash');` at the top of mobile/app/_layout.tsx, then:
   (cd mobile && APP_VARIANT=production OUTPOST_MOBILE_DOGFOOD_OTA=1 OUTPOST_MOBILE_BUILD_CHANNEL=dogfood \
     OUTPOST_MOBILE_GIT_SHA="$(git rev-parse HEAD)" \
     npx expo export --platform "$PLATFORM" --output-dir "$EXPORT_DIR")
   git checkout -- mobile/app/_layout.tsx
   ```
3. **Sign and publish the drill bundle using the vaulted private key in a temp directory outside git, then wipe the temp dirs:**
   ```sh
   KEYDIR=$(mktemp -d)
   # Save the OTA private key from your password vault to "$KEYDIR/ota-private-key.pem", then:
   node mobile/scripts/updates-client.mjs publish \
     --base-url https://updates.outpost.tumbleweedlabs.com \
     --export-dir "$EXPORT_DIR" \
     --platform "$PLATFORM" \
     --runtime-version "$RUNTIME_VERSION" \
     --git-sha "$(git rev-parse HEAD)" \
     --publish-sequence "$NEXT_SEQ" \
     --private-key-file "$KEYDIR/ota-private-key.pem" \
     --certificate-file mobile/certs/certificate.pem \
     --idempotency-key "drill5-${PLATFORM}-$(date -u +%s)"
   rm -rf -- "$KEYDIR" "$EXPORT_DIR"
   ```
4. **Trigger and observe crash-rollback on device:** open/resume `Outpost` on the physical phone, tap `"Update ready — Tap to reload"` (the app launches into the throw-on-boot bundle and crashes), then reopen the app.
5. **Restore clean `main` tip:**
   ```sh
   gh workflow run mobile-dogfood.yml --ref main -f force_ota=true
   ```

- [ ] **PASS:** `expo-updates` detects the failed launch on boot and automatically rolls back to the last known-good bundle (prior working OTA or embedded native bundle) on relaunch.
- [ ] **PASS:** App boots cleanly without losing Keychain/Keystore sign-in credentials or local SQLite data.
- [ ] **PASS:** **User Settings → App version** shows the recovered known-good update ID (or `"Embedded"`), and running `mobile-dogfood.yml` with `force_ota=true` restores normal OTA delivery from `main`.

### Rollout Drill Results

| Date | Drill | Commit / Tag | Device / Target | Tester | Result | Notes |
| --- | --- | --- | --- | --- | --- | --- |
| | Drill 1: DNS (`ns1`–`ns3`) & `outpost-updates` | | `updates.outpost.tumbleweedlabs.com` | | | |
| | Drill 2: VPS `:edge` deploy, snapshot & rollback | | DreamHost VPS | | | |
| | Drill 3: Initial native installs & continuity | | iOS + Android | | | |
| | Drill 4: Live pure-JS OTA (Track 4 `#1510`) | | iOS + Android | | | |
| | Drill 5: Deliberate failed-boot crash rollback | | Physical dogfood phone | | | |

---

## Suspected Key Compromise — Quick Response

| Compromised credential | Immediate action |
| --- | --- |
| `OUTPOST_OTA_SIGNING_PRIVATE_KEY_PEM` | Set `ENABLE_MOBILE_DOGFOOD=false`, replace `certificate.pem` on `outpost-updates` immediately, then follow [Emergency OTA-Key Replacement](#emergency-ota-key-replacement). |
| `OUTPOST_UPDATES_PUBLISH_TOKEN` | Rotate the token on `outpost-updates` (Coolify) immediately, update `mobile-dogfood`, and audit `/api/delivery-state` and `/api/fingerprints`. |
| Apple Distribution `.p12` | Revoke the certificate in Apple Developer portal, follow [Annual Apple Distribution Certificate Renewal](#annual-apple-distribution-certificate-renewal) across both Environments, and audit recent TestFlight uploads. |
| App Store Connect API `.p8` (`mobile-dogfood` or `mobile-release`) | Revoke only the affected key in App Store Connect immediately, issue a replacement `.p8` in that Environment, and audit App Store Connect activity logs. |
| Google Play upload keystore | Request an upload key reset in Google Play Console immediately (blocks the leaked key once reset activates), update both Environments, and audit Play Console release history. |
| Google Play service account JSON (`mobile-dogfood` or `mobile-release`) | Delete only the affected JSON key in Google Cloud IAM immediately, generate a replacement in that Environment, and audit Play Console activity. |
| Android PEPK master keystore | Because the key is enrolled in Google Play App Signing, Google Play Console supports a one-time app signing key upgrade for new installs, but treat any compromise of the offline vault as a critical incident and audit all vault contents immediately. |
