# Emulator & Simulator Verification Checklist (Dogfood OTA & App Version — `#1530` / `#1565` / `#1566`)

Itemized iOS Simulator and Android Emulator verification checklist for the mobile UI surfaces introduced by **Spec `#1530` (Continuous Delivery & Dogfooding)**: **User Settings → App version** (`#1566`), the dogfood `"Update ready — Tap to reload"` banner (`#1565`), and the shared `GuardedReloadConfirmSheet` dirty-draft reload guard (`#1565` / `#1566`).

> **Scope & separation:** This checklist covers simulator/emulator UI, layout, theming, and interactive reload-guard verification per [`docs/development.md`](../../docs/development.md#mobile-emulator--simulator-qa-required-way-of-working). Physical-device rollout drills (DNS, TestFlight/Play Internal installs, live signed OTA delivery, and crash-rollback verification) live separately in [`mobile/docs/release-signing-runbook.md`](release-signing-runbook.md#operator-passfail-verification-checklist-post-merge-live-rollout--failure-drills).
>
> **Concurrency rule:** Boot at most two virtual devices at once (**Batch A:** iPhone + iPad simulators, shut down cleanly via `xcrun simctl shutdown` before starting **Batch B:** Android phone + Android tablet emulators, shut down cleanly via `adb emu kill`).

---

## Live QA Environment Setup

1. Run a live local HTTPS Showcase `Instance` (`outpost -tags webui` + `outpost-seed -showcase` + `outpost-fakemail`, Maya Lin `maya@linhome.example` / `outpost-showcase-password-123`) with its ephemeral root CA trusted in the simulator keychain (`xcrun simctl keychain <udid> add-root-cert <ca.crt>`) or emulator user-CA store.
2. Verify both build-time UI modes:
   - **Public / non-OTA mode (`OUTPOST_MOBILE_DOGFOOD_OTA=0`):** Standard `Outpost` or `Outpost Dev` build where `updates.enabled` is `false`.
   - **Dogfood OTA mode (`OUTPOST_MOBILE_DOGFOOD_OTA=1`):** Production-identity dogfood build (or controller-exercised simulator harness) where `updates.enabled` is `true`, exercising embedded launch, live OTA launch, update-ready banner, manual check, and dirty-draft reload confirmation.

---

## Testing Matrix

### A. Batch A — iOS Simulators (`iPhone` + `iPad`, shut down before Android)

Verify every item below in both **Light** and **Dark** modes, confirming iPad stays strictly in **Flat Architectural** (`ADR-0035` / `ADR-0038`) with zero nested card framing or clipping.

#### User Settings → App version
- [ ] **A1. Public / non-OTA build cleanliness (iPhone & iPad, Light & Dark):** Open **User Settings → App version**. Verify only native **Version** (marketing version from `expo-application`) and **Build** (native build number) appear; confirm no Native commit, Live OTA commit, Update ID, Runtime fingerprint, `"Check for update"`, or `"Reload to apply update"` controls render.
- [ ] **A2. Dogfood OTA embedded-launch provenance (iPhone & iPad, Light & Dark):** Open **User Settings → App version** on an OTA-enabled embedded launch. Verify **Version**, **Build**, **Native commit** (7-char short SHA), **Live OTA commit** (`Matches native`), **Update ID** (`Embedded`, no Copy button), **Runtime fingerprint** (12-char mono prefix), and **Check for update** render cleanly with tabular monospace numerals and hairline dividers.
- [ ] **A3. Dogfood OTA live-update provenance & copy (iPhone & iPad, Light & Dark):** After applying a dogfood OTA, verify **Native commit** and **Live OTA commit** show distinct 7-char short SHAs, **Update ID** shows the truncated UUID with an inline **Copy** button, and tapping **Copy** copies the full UUID and displays the global toast `"Update ID copied"`.
- [ ] **A4. Manual update check & error/emergency banners (iPhone & iPad, Light & Dark):** Tap **Check for update**. Verify busy indicator (`Checking for update…` / `Downloading update…`), `"Up to date"` status when current, error `InlineNoticeBanner` when unreachable, and emergency-launch rollback warning banner when `isEmergencyLaunch` is true.

#### Dogfood `"Update ready — Tap to reload"` Banner
- [ ] **A5. Banner placement & Flat Architectural tablet layout (iPhone & iPad, Light & Dark):** When an update finishes downloading, verify the subtle `"Update ready — Tap to reload"` `InlineNoticeBanner` with `HairlineDivider` appears cleanly in `AppShell`'s top banner slot across Tabs/Rail without clipping headers or status bars.
- [ ] **A6. Banner dismiss vs Settings fallback (iPhone & iPad, Light & Dark):** Tap the banner's dismiss (`×`) button. Verify the banner disappears and top spacing collapses cleanly, while **User Settings → App version** retains `"Reload to apply update"`.
- [ ] **A7. App Lock & AuthGate suppression (iPhone & iPad, Light & Dark):** Enable **App Lock** and lock the app (and also test signed-out **AuthGate**). Verify the update banner never renders over the lock shield or auth screen and reload triggers are blocked.

#### `GuardedReloadConfirmSheet` & Dirty-Draft Safety
- [ ] **A8. Clean reload (iPhone & iPad, Light & Dark):** With no unsaved edits, tap the banner or **Reload to apply update**. Verify no confirmation sheet opens and the reload executes immediately.
- [ ] **A9. Dirty editor flush & confirmation (iPhone & iPad, Light & Dark):** Leave unsaved or conflicted (`Changed on another device`) edits in an active editor (Mail composer, Notes, Scratchpad, Task description, or Drive Markdown) and tap reload. Verify:
  - Progress label shows `"Saving changes before reload…"` while flushing.
  - If unsaved changes remain, `GuardedReloadConfirmSheet` opens in proper Phone sheet / iPad centered Flat modal styling listing the dirty draft(s).
  - Tapping **Keep editing** closes the sheet without reloading and preserves edits.
  - Tapping **Discard & reload** transitions the progress label to `"Reloading…"` (never `"Saving changes before reload…"`) and triggers reload.

---

### B. Batch B — Android Emulators (Phone + Tablet, iOS simulators shut down first)

Verify every item below in both **Light** and **Dark** modes, confirming Android Tablet stays strictly in **Flat Architectural** (`ADR-0035` / `ADR-0038`).

#### User Settings → App version
- [ ] **B1. Public / non-OTA build cleanliness (Phone & Tablet, Light & Dark):** Open **User Settings → App version** and confirm only native **Version** and **Build** render, with zero OTA rows or update controls.
- [ ] **B2. Dogfood OTA embedded & live provenance (Phone & Tablet, Light & Dark):** Verify **Native commit**, **Live OTA commit** (`Matches native` vs distinct short SHA), **Update ID** (`Embedded` vs truncated UUID + **Copy** toast `"Update ID copied"`), **Runtime fingerprint**, and **Check for update** states (`Checking for update…`, `Downloading update…`, `Up to date`, error banner, emergency-launch rollback warning).

#### Dogfood `"Update ready — Tap to reload"` Banner
- [ ] **B3. Banner placement, dismiss, & safety gates (Phone & Tablet, Light & Dark):** Verify `"Update ready — Tap to reload"` renders cleanly below the status bar / inside tablet Flat chrome, dismisses cleanly without removing Settings' **Reload to apply update**, and never appears or triggers over **App Lock** (`FLAG_SECURE` / lock screen) or **AuthGate**.

#### `GuardedReloadConfirmSheet` & Dirty-Draft Safety
- [ ] **B4. Clean & dirty-draft guarded reload (Phone & Tablet, Light & Dark):** Verify clean reload proceeds without prompting, dirty/conflicted editors flush first (`"Saving changes before reload…"`), `GuardedReloadConfirmSheet` renders with readable Light/Dark contrast and bullet list when multiple drafts are dirty, **Keep editing** preserves edits, and **Discard & reload** displays `"Reloading…"` and executes reload.

---

## Verification Log

| Date | Batch / Device | Theme | Build Mode | Result | Notes |
| --- | --- | --- | --- | --- | --- |
| | Batch A — iPhone Simulator | Light / Dark | Public & Dogfood | | |
| | Batch A — iPad Simulator | Light / Dark | Public & Dogfood | | |
| | Batch B — Android Phone Emulator | Light / Dark | Public & Dogfood | | |
| | Batch B — Android Tablet Emulator | Light / Dark | Public & Dogfood | | |
