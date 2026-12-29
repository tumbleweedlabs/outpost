# Outpost Agent & Contributor Pointers

Canonical entry point for contributors and AI coding agents (`CLAUDE.md` is a symlink to this file). Read the linked sources directly rather than duplicating their rules.

## Terminology & Standards

- [GLOSSARY.md](GLOSSARY.md) — Canonical domain terms (Instance, Workspace, Apps, Outpost Drive Offline Manager, etc.).
- [CODING_STANDARDS.md](CODING_STANDARDS.md) — Review-time testing, error-summary, workspace-isolation, and cross-platform UI standards.
- [docs/development.md](docs/development.md) — Build, live dev (`make dev`), toolchain configs, CI jobs, optional local CodeRabbit CLI review, and verification commands.
- [docs/release-checklist.md](docs/release-checklist.md) — Release gates and tagging checklists.

## Key Architecture Decision Records

- [ADR-0001](docs/adr/0001-open-source-license.md) — Apache-2.0 license and CLI subprocess boundary.
- [ADR-0002](docs/adr/0002-multi-user-auth-and-credential-encryption.md) — Multi-user auth, sessions, and credential encryption.
- [ADR-0003](docs/adr/0003-core-tech-stack-and-packaging.md) — Pure-Go (`CGO_ENABLED=0`), SQLite WAL, single binary.
- [ADR-0006](docs/adr/0006-drive-notes-storage-backend-and-indexing.md) — Drive and Notes storage backends and indexing.
- [ADR-0008](docs/adr/0008-web-ui-shell-navigation-and-design-system.md) — Web shell, Surface styles, and Chromium target.
- [ADR-0013](docs/adr/0013-api-contract-delta-sync-streaming-and-versioning.md) — Additive `/api/v1` contract and delta sync.
- [ADR-0024](docs/adr/0024-specs-build-on-a-spec-branch-and-land-as-one-pr.md) — Spec branches land as one PR (`all-go`, `all-contract`).
- [ADR-0025](docs/adr/0025-migration-numbers-are-assigned-when-a-branch-is-updated.md) — Forward-only SQLite migration numbering.
- [ADR-0027](docs/adr/0027-extracted-domain-modules-write-origins-and-leaf-problems.md) — Domain write origins and `ProviderOutbox`.
- [ADR-0035](docs/adr/0035-mobile-apps-use-react-native-with-expo.md) — React Native / Expo mobile architecture and Flat Architectural tablet lock.
- [ADR-0037](docs/adr/0037-mobile-app-and-server-compatibility.md) — Mobile/server compatibility contract.
- [ADR-0038](docs/adr/0038-cross-platform-ui-primitives-action-parity-and-toast-undo-contract.md) — Shared UI primitives, Two-Editor Rule, and Trash/Undo contract.
- [ADR-0039](docs/adr/0039-outpost-drive-native-virtual-drive-architecture.md) — Outpost Drive Rust and Tauri tray architecture.
- [ADR-0040](docs/adr/0040-zero-wait-ux-cross-platform-caching-keep-alive-and-budgets.md) — Zero-Wait UX, `<Activity>` keep-alive, and performance budgets.

## Verification & Local Setup

- `make fmt` — Format Go (`gofmt -s`) and JS/TS/CSS (`oxfmt`) surfaces.
- `make lint` — Run Go, JS/TS, repo-wide shell, and workflow linters.
- `make pre-pr BASE=origin/main` — Surface-aware local pre-PR gate before opening a PR.
- Configure git blame to skip bulk formatting commits once `.git-blame-ignore-revs` lands in the formatting rollout (once per checkout):

  ```sh
  git config blame.ignoreRevsFile .git-blame-ignore-revs
  ```

## Mobile Emulator & Simulator QA

- Every mobile feature or Wave PR requires itemized interactive verification on a booted iOS Simulator and/or Android Emulator against a live local HTTPS Showcase Instance (keeping physical-device-only checks in `mobile/docs/wave*-real-device-checklist.md`); see [docs/development.md#mobile-emulator--simulator-qa-required-way-of-working](docs/development.md#mobile-emulator--simulator-qa-required-way-of-working).
