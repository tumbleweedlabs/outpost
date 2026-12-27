# Codebase Deepening Hotspots Across Go, Web, Mobile & Outpost Drive

- **Research ticket**: [#1491](https://github.com/tumbleweedlabs/outpost/issues/1491)
- **Parent map**: [#1487](https://github.com/tumbleweedlabs/outpost/issues/1487)
- **Base commit**: `d1596058` (`origin/main`)
- **Vocabulary**: Uses exact `codebase-design` terms (**module**, **interface**, **depth**, **seam**, **adapter**, **leverage**, **locality**) and `GLOSSARY.md` domain terms. Concrete interfaces are intentionally **not** locked here; interface design belongs to the follow-up grilling session ([#1495](https://github.com/tumbleweedlabs/outpost/issues/1495)).

---

## 1. Methodology & High-Churn Signal

Following the exploration phase of `improve-codebase-architecture`, we weighted our scan by recent commit churn across the last 200–400 commits on `main` across all four surfaces — Go server (`internal/`), Web (`web/src/`), Mobile (`mobile/src/`, `mobile/modules/`), and **Outpost Drive** (`drive/`) — paired with structural inspection of module seams, exported surface area, cross-file coupling, and testability.

### Highest-Churn Production Hotspots (Last 400 Commits)

| Surface | Highest-Churn Production Files / Directories | Observed Churn Signal |
| :--- | :--- | :--- |
| **Mobile** | `mobile/src/core/root-providers.tsx` (52 commits, 4,901 LOC), `mobile/src/screens/` (87 recent dir commits), `mobile/src/queue/` (24 `index.ts`, 18 `background-mail-send.ts`), `mobile/src/storage/` (21 `index.ts`), `mobile/src/screens/*/*-queries.ts` (15–20 commits each) | Session lifecycle, storage open/hydration, sync, `Pending Changes`, and screen cache-read wiring absorb nearly every cross-App change. |
| **Web** | `web/src/cache/` (65 recent dir commits), `web/src/calendar/` (62 recent dir commits: `agenda.tsx` 23, `event-dialog.tsx` 16), `web/src/realtime/` (`dispatcher.ts` 18, `delta-sync.ts` 10 recent), `web/src/shell/workspace.tsx` (17) | Cache policy fences, multi-tab sync/wipe globals, and Calendar dialog/agenda orchestration churn on nearly every Zero-Wait and Calendar RSVP/Trash change. |
| **Outpost Drive** | `drive/crates/outpost-drive-cli/src/daemon.rs` (12 commits, 4,457 prod LOC / 4,985 total), `drive/crates/outpost-drive-core/src/http.rs` (11), `storage.rs` (9 commits, 3,218 prod LOC, 83 `pub fn`s), `drive/crates/outpost-drive-fuse/src/fs.rs` (8 commits, 4,818 prod LOC) | Daemon runtime, IPC control plane, and path-status ancestor rollups are entangled inside the CLI binary crate and duplicated into the FUSE crate. |
| **Go Server** | `internal/app/instance.go` (35 commits, 1,278 LOC), `internal/httpapi/mobile_protocol.go` (26), `internal/httpapi/router.go` (24), `internal/app/start_pillars.go` (20), `internal/calendar/events.go` (18; 8 recent), `internal/calendar/trash.go` (13; 8 recent), `internal/syncconn/outbox.go` (6 recent), `internal/syncconn/push.go` (5 recent), `internal/calendar/ports.go` (5 recent) | Calendar `Received Invitation` decline-to-Trash and partial recurring Trash widened the `ProviderOutbox` seam and leaked iCalendar recomposition into `internal/syncconn`; mobile/Drive protocol policy validation is copy-pasted across two files. |

---

## 2. Candidate Summary Matrix

| # | Candidate Module | Surface | Strength | Primary Friction Pattern | ADR Check |
| :-: | :--- | :--- | :--- | :--- | :--- |
| **1** | **Mobile Workspace Runtime** | Mobile | **Strong** | 3,725-line React lifecycle monolith (`RootProviders`) with 35 `useEffect`s & ambient headless-storage locks | Honors ADR-0035, ADR-0036 |
| **2** | **Web Workspace Cache & Sync Session** | Web | **Strong** | 12 mutable module-level globals (`active-store.ts`, 41 importers), 3 lazy-load choreography paths, policy fence leaked into `workspace.tsx` | Honors ADR-0040 |
| **3** | **Outpost Drive Runtime & Shared Path-Status Projection** | Outpost Drive | **Strong** | 4,457 prod LOC daemon trapped in CLI crate + duplicated status ancestor-rollup across CLI & FUSE over 83-method `AccountStorage` | Reinforces ADR-0039 |
| **4** | **Calendar Invitation & Synced-Decline Provider Outbox Seam** | Go Server | **Strong** | 7-method `ProviderOutbox` seam leaking iCalendar/RSVP merge logic into `syncconn/outbox.go` + pass-through single-adapter glue | Refines ADR-0027 (no reversal) |
| **5** | **Web Calendar Event Session** | Web | **Worth exploring** | Pure-function extraction without locality: 15+ micro-helpers + 11-mode state machine tangled inside 2,513-line `event-dialog.tsx` | Honors ADR-0014, ADR-0038 |
| **6** | **Per-App Mobile Read-Through Store** | Mobile | **Worth exploring** | Shallow 100-export `bulk-cache.ts` + 5,092-line `search-index.ts` force 6 screen query modules to hand-wire cache/FTS/disk-full plumbing | Honors ADR-0036, ADR-0040 |
| **7** | **Unified Client Protocol Policy Gate** | Go Server | **Worth exploring** | Copy-pasted mobile & Outpost Drive protocol-revision gates (`mobile_protocol.go` vs `drive_protocol.go`) ahead of `outpost-desktop` | Honors ADR-0037, ADR-0039 |
| **8** | **Instance Composition Graph & Single-Adapter Glue** | Go Server | **Speculative** | 15+ late-bound `Set*`/`bind()` hooks and 4 single-adapter pass-through files across `internal/app/` + 35-field `httpapi.Dependencies` | Honors ADR-0027 |

---

## 3. Detailed Deepening Candidates (HTML-Report Ready)

Each card below maps 1-to-1 onto the `improve-codebase-architecture` visual HTML report structure (**Files**, **Deletion Test**, **Problem**, **Solution**, **Benefits**, **Before / After Diagram**, **ADR Check**, and **Recommendation Strength**).

---

### Candidate 1: Mobile Workspace Runtime

- **Surface**: Mobile (`mobile/src/core/`, `mobile/src/queue/`, `mobile/src/sync/`)
- **Recommendation Strength**: `Strong`
- **Churn**: `mobile/src/core/root-providers.tsx` — **52 commits** in the last 400 (#1 highest-churn file in `mobile/`), **4,901 LOC** total (**3,725 LOC inside the single `RootProviders` function** `L1094-L4818`).

#### Files / Modules Involved
- `mobile/src/core/root-providers.tsx` (4,901 LOC; 35 `useEffect`s, 7 `useRef`s, 6 `useState`s, 64 React hook calls)
- `mobile/src/core/mobile-runtime-context.tsx` (14 commits)
- `mobile/src/queue/background-mail-send.ts` (18 commits, 2,522 LOC — shares SQLite opening/idle locks with `RootProviders`)
- `mobile/src/sync/engine.ts` (1,245 LOC), `mobile/src/sync/background-prefetch.ts`, `mobile/src/storage/storage.ts` (319 LOC)

#### Deletion Test
- **Pass-through glue inside `root-providers.tsx`** (`createForegroundLifecycleBridge`, `NativeAppearanceSyncBridge`, `ThemeControllerBridge`, `syncChangeListeners` fan-out, and half a dozen ref-synchronized closure adapters like `engineAuthSession`): deleting them as separate React-hook bridges causes complexity to **vanish** once absorbed into one non-React runtime.
- **Session boot/teardown/wipe orchestration** (`startSignedInSession`, `COLD_LAUNCH_HYDRATION_TIMEOUT_MS` splash gate, ordered `WIPE_STAGE_ORDER` execution, `markLiveStorageOpening` / `waitForHeadlessStorageIdle` coordination): deleting it from `RootProviders` without a replacement would scatter boot and wipe invariants across UI entry points and headless background tasks — proving this behavior *wants* to live behind a real, deep module seam outside React.

#### Problem
Understanding how a signed-in mobile `Workspace` boots from cold launch, hydrates `cache.db` before releasing the native splash screen, reconciles the per-device Files app toggle, wires `MobileSyncEngine`, registers all 6 Apps' `Pending Changes` replay rules, ingests Share Extension captures, coordinates `App Lock`, or executes an ordered terminal wipe requires reading a **3,725-line React function** with 35 interleaved `useEffect`s and closure-captured teardown promises (`inFlightSessionTeardownRef`, `liveStorageRef`, `livePersistenceRef`, `liveAutomaticFileCacheRef`, `liveFilesProviderRef`).
- **Leaked seam with headless background runs**: Foreground `RootProviders` and headless iOS `BGAppRefreshTask` / Android `WorkManager` wakeups coordinate the ADR-0036 single-SQLite-writer invariant via ad-hoc module globals (`markLiveStorageOpening`, `waitForHeadlessStorageIdle`, `setActiveBackgroundRefreshProvider`, `setActiveBackgroundMailSendProvider`) rather than crossing one runtime seam.
- **Hard to test through the interface**: Testing cold-launch splash timeouts, storage-open failure recovery, session teardown races, or wipe ordering forces rendering the entire `RootProviders` React Native tree and stubbing `AppState`, `Appearance`, Expo modules, navigation buses, and 20+ props on `RootProvidersProps` / `LiveMobileRuntimeConfig`.

#### Solution (Plain-English Deepening Direction)
Extract a framework-free **Mobile Workspace Runtime** module (plain TypeScript, zero React hooks or JSX) that owns the entire `Workspace` session lifecycle: storage open and cold-launch hydration gate, `MobileSyncEngine` + `Pending Changes` + `Available Offline` + `App Lock` + native Files provider supervision, foreground/headless SQLite serialization, and ordered terminal wipe. Expose a small lifecycle interface (start/bind `Workspace` session, observe state snapshot, drive foreground/background transitions, request sign-out/wipe, acquire headless background slot). Reduce `RootProviders` to a thin React adapter that binds OS/UI adapters, subscribes to runtime state via `useSyncExternalStore`, and renders context providers.

#### Benefits (Locality, Leverage, Testability)
- **Locality**: Every boot-ordering rule, teardown race guard, wipe stage, and foreground-vs-headless SQLite lock lives in one state machine instead of 35 `useEffect` closures and scattered module globals.
- **Leverage**: Both the foreground UI shell (`RootProviders`) and headless background tasks (`background-mail-send.ts`, `background-prefetch.ts`) reuse one runtime seam instead of re-implementing session boot and storage coordination.
- **Testability**: Cold-launch hydration timeouts, mid-teardown re-sign-in races, disk-full startup recovery, and ordered terminal wipe become fast, deterministic unit tests against fake clock/SQLite/filesystem adapters — with zero React Native rendering overhead.

#### Before / After Structural Sketch

```mermaid
flowchart LR
  subgraph Before["Before: 3,725-line React Monolith + Ambient Locks"]
    RP["RootProviders.tsx\n(35 useEffects, mutable refs,\nboot + hydrate + sync + wipe)"]
    BG["Headless Background Tasks\n(background-mail-send / prefetch)"]
    GL["Ambient Module Globals\n(markLiveStorageOpening,\nsetActiveBackground*Provider)"]
    S1["Storage / Sync / Queue / Push /\nAppLock / FilesProvider (14+ modules)"]
    RP --> S1
    RP --> GL
    BG --> GL
    BG --> S1
  end

  subgraph After["After: Deep Mobile Workspace Runtime"]
    RP2["RootProviders.tsx\n(Thin React binding +\nuseSyncExternalStore)"]
    BG2["Headless Background Tasks"]
    RT["Mobile Workspace Runtime\n(Small lifecycle interface;\nhides boot, hydration gate,\nsync/queue, wipe, headless lock)"]
    AD["Injected OS / Storage / HTTP Adapters"]
    RP2 --> RT
    BG2 --> RT
    RT --> AD
  end
```

#### ADR Check
- **No ADR conflict.** Preserves every guarantee of **ADR-0035** (React Native + Expo) and **ADR-0036** (two-file SQLite, single SQLite writer, ordered terminal wipe, ~1.5 s cold-launch splash hydration cap).

---

### Candidate 2: Web Workspace Cache & Sync Session

- **Surface**: Web (`web/src/cache/`, `web/src/realtime/`, `web/src/shell/workspace.tsx`)
- **Recommendation Strength**: `Strong`
- **Churn**: `web/src/cache/` (**65 recent dir commits**), `web/src/realtime/dispatcher.ts` (**18 commits**, 1,072 LOC), `web/src/shell/workspace.tsx` (**17 commits**, 578 LOC), `web/src/realtime/delta-sync.ts` (**10 recent commits**, 2,180 LOC).

#### Files / Modules Involved
- `web/src/cache/active-store.ts` (264 LOC — **12 mutable module-level globals** imported directly by **41 non-test files** across Mail, Calendar, Drive, Notes, Tasks, Contacts, Settings, Workbench, and Shell)
- `web/src/cache/runtime.ts` (14 LOC re-export barrel), `web/src/cache/registry.ts` (62 LOC), `web/src/cache/use-cache-hydration.ts` (327 LOC), `web/src/cache/terminal-wipe.ts` (400 LOC), `web/src/cache/query-persistence.ts` (192 LOC), `web/src/cache/warmup.ts` (908 LOC)
- `web/src/realtime/use-workspace-events.ts` (254 LOC manual lazy-forwarding proxy), `web/src/realtime/dispatcher.ts` (1,072 LOC), `web/src/realtime/delta-sync.ts` (2,180 LOC), `web/src/realtime/sync-leader.ts` (453 LOC)
- `web/src/shell/workspace.tsx` (lines 135–350 manually orchestrating `cacheDisableFenceRef`, `pendingDisableWipeRef`, `cacheWipedRef`, `cacheWasOnRef`, `cachePolicySyncTick`, `warmupResetTick`, and terminal wipe callbacks)

#### Deletion Test
- **Shallow pass-throughs & ambient global setters**: Deleting `web/src/cache/runtime.ts` (14 LOC), `web/src/cache/registry.ts` (62 LOC), the 250-line manual method-by-method forwarding proxy in `use-workspace-events.ts` (`createLazyWorkspaceEventDispatcher`), and the 12 mutable global setters/getters in `active-store.ts` (`bindActiveUserCacheStore`, `setBrowserCachePolicy`, `registerSessionWipeTrigger`, `registerLocalStorageClearHook`, `registerExternalHandleCloser`, `setSyncLeaderRole`, `observePreOpenApiSeq`) eliminates pure plumbing that exists only because one logical `Workspace` session was fragmented across 10 sibling files.
- **Leaked policy state machine in `workspace.tsx`**: The Admin/User/**Shared Device Session** live cache-disable fence (`cacheDisableFenceRef` + `pendingDisableWipeRef` + `cachePolicySyncTick`, lines 166–350) is real, load-bearing behavior — it is simply sitting on the wrong side of the seam inside a React shell view instead of inside the cache/sync session module.

#### Problem
- **Ambient singleton coupling**: 41 files across every `App` import mutable module globals from `web/src/cache/active-store.ts` (`isPersistentBrowserStorageAllowed`, `getActiveUserCacheStore`, `isSyncLeaderForUser`, `withoutQueryPersistence`, `getLocalTabID`). Unit tests must manually remember to clear multiple hidden maps/sets or risk cross-test leakage.
- **8-file hop for one concept**: Tracing what happens when an Admin disables browser caching live or a **Shared Device Session** expires requires bouncing across `workspace.tsx` → `use-workspace-events.ts` → `dispatcher.ts` → `sync-leader.ts` → `use-cache-hydration.ts` → `terminal-wipe.ts` → `active-store.ts` → `idb-store.ts`.
- **Three independent lazy-load choreography paths**: `use-workspace-events.ts` lazily imports `dispatcher.ts` (with custom backoff retry + `startEpoch` forwarding proxy), `use-cache-hydration.ts` separately lazily imports `runtime.ts` (with `raceRuntime` timeout guards), and `workspace.tsx` separately lazily imports `warmup.ts` (with `requestAnimationFrame` + `visibilitychange` + `warmupResetTick`). All three are parts of the same post-mount `Workspace` runtime!

#### Solution (Plain-English Deepening Direction)
Collapse the ambient global bag (`active-store.ts`), 150 ms hydration gate, Admin/User/**Shared Device Session** cache-disable fence (currently in `workspace.tsx`), cross-tab terminal wipe, leader election (`Web Locks` + `BroadcastChannel`), SSE/delta catch-up, and warm-up scheduler behind one deep **Web Workspace Cache & Sync Session** module instantiated per signed-in `User`. Preserve ADR-0040's initial-bundle split with **one** lightweight lazy-loader seam for the entire session runtime (instead of three competing lazy wrappers). Give the 41 `App` callers a narrow, explicit read-only browser-storage policy / session accessor (or React context + explicit session handle for non-React adapters) instead of mutating 12 module-level globals.

#### Benefits (Locality, Leverage, Testability)
- **Locality**: All privacy-critical cache-disable fences, generation-counter wipes, bfcache handle teardown, and leader/follower transitions live in one module — fix a race once, fixed across every tab and `App`.
- **Leverage**: `WorkspaceChrome` drops ~180 lines of ref/tick juggling; `App` callers learn one tiny storage-policy interface instead of reaching into internal cache globals.
- **Testability**: Multi-tab leader handoff, live Admin cache disable during an in-flight wipe, and 150 ms hydration timeouts become isolated pure-TypeScript session tests with zero global teardown boilerplate and zero React shell mounting.

#### Before / After Structural Sketch

```mermaid
flowchart TB
  subgraph Before["Before: 12 Ambient Globals + 3 Lazy Loaders + Leaked Policy Fence"]
    WS["shell/workspace.tsx\n(cacheDisableFenceRef, wipe refs,\nwarmup rAF boot, dispatcher refs)"]
    L1["use-workspace-events.ts\n(254-line lazy proxy)"]
    L2["use-cache-hydration.ts\n(lazy runtime.ts + raceRuntime)"]
    L3["warmup.ts\n(lazy import in workspace.tsx)"]
    AS["cache/active-store.ts\n(12 mutable module globals)"]
    TW["terminal-wipe.ts + registry.ts"]
    DS["dispatcher.ts + delta-sync.ts + sync-leader.ts"]
    APPS["41 App/UI Callers"]

    WS --> L1 & L2 & L3 & AS
    L1 --> DS
    L2 --> TW
    DS & TW & L3 --> AS
    APPS --> AS
  end

  subgraph After["After: One Per-User Web Workspace Cache & Sync Session"]
    WS2["shell/workspace.tsx\n(Declarative shell chrome)"]
    SESS["Web Workspace Cache & Sync Session\n(Single lazy runtime seam; owns hydration gate,\npolicy fence, leader SSE/delta, warmup, wipe)"]
    POL["Narrow Storage-Policy Read Seam"]
    APPS2["App Callers"]

    WS2 --> SESS
    SESS --> POL
    APPS2 --> POL
  end
```

#### ADR Check
- **No ADR conflict.** Preserves every requirement of **ADR-0040** (150 ms bounded hydration gate, lazy bundle split off initial `/mail`, `Web Locks` + `BroadcastChannel` single leader, two-level Admin/User cache disable, **Shared Device Session** zero-persistence guarantees).

---

### Candidate 3: Outpost Drive Daemon Runtime & Shared Path-Status Projection

- **Surface**: Outpost Drive (`drive/crates/outpost-drive-cli/`, `drive/crates/outpost-drive-fuse/`, `drive/crates/outpost-drive-core/`)
- **Recommendation Strength**: `Strong`
- **Churn**: `drive/crates/outpost-drive-cli/src/daemon.rs` — **12 commits** (#1 highest-churn file in `drive/`, **4,457 prod LOC** / 4,985 total); `drive/crates/outpost-drive-core/src/storage.rs` — **9 commits** (3,218 prod LOC, **83 `pub fn`s**); `drive/crates/outpost-drive-fuse/src/fs.rs` — **8 commits** (4,818 prod LOC).

#### Files / Modules Involved
- `drive/crates/outpost-drive-cli/src/daemon.rs` (4,457 prod LOC inside the CLI binary crate: `DaemonState`, `BatchLookupContext`, `DaemonOsSyncAdapter`, `DaemonDbusBridge`, `DaemonIpcHandler`, `run_daemon`, `run_sync_supervisor`, `evict_auto_cache_to_cap`, conflict/trash-impact IPC marshaling, daily update/compat checks)
- `drive/crates/outpost-drive-fuse/src/status.rs` (840 LOC — `build_directory_status_json` duplicates `daemon.rs`'s `BatchLookupContext` temp-ID chain resolution and ancestor status rollup!)
- `drive/crates/outpost-drive-core/src/storage.rs` (3,218 prod LOC, 83 `pub fn`s exposing raw table queries across `cache.sqlite` and `durable.sqlite`)
- `drive/crates/outpost-drive-core/src/offline.rs` (5,320 prod LOC)

#### Deletion Test
- **Duplicated path-status rollup**: `BatchLookupContext` in `daemon.rs:263-449` explicitly comments *"Mirrors `outpost-drive-fuse/src/status.rs` ancestor rollup so Dolphin, Nautilus, Folio, and Strata agree on `Conflict` > `Error` > `Uploading` > `PendingChanges` > `AvailableOffline`."* Both files independently call `list_conflicts()`, `list_pending_changes()`, walk `resolve_temp_id` chains, and populate ancestor path/ID hash sets. Deleting both duplicated rollups and putting one **Drive Path-Status Projection** in `outpost-drive-core` deletes ~250 lines of duplicate state-priority logic and eliminates silent badge drift between IPC file managers (Dolphin/Nautilus/Folio) and FUSE virtual status (Strata).
- **Daemon runtime trapped in CLI crate**: Deleting daemon supervision, IPC request handling, revocation teardown, and auto-cache eviction from `outpost-drive-cli` — moving them into a dedicated daemon/runtime module behind OS-mount and UI-host seams — leaves `outpost-drive-cli` as a small, crisp command parser and IPC client while making the runtime directly reusable for **Wave 3 Windows** (`ADR-0039`).

#### Problem
- **Wrong seam placement**: A binary CLI crate (`outpost-drive-cli`) owns 4,457 lines of core daemon orchestration (`DaemonState` holds 26 fields across `Mutex`/`RwLock`/`Atomic*`/`watch::Sender`), mixing Linux-specific D-Bus/FUSE/Strata/Omarchy wiring with cross-platform sync supervision, revocation confirmation, conflict resolution, and cache eviction.
- **Wide low-level storage interface**: `AccountStorage` in `outpost-drive-core/src/storage.rs` exposes **83 `pub fn` methods**, forcing upper crates (`daemon.rs`, `outpost-drive-fuse/src/status.rs`) to assemble multi-table joins and temp-ID resolution chains by hand.
- **Hard to test without full harness**: Testing daemon state transitions (e.g., sync backoff → revocation lock → IPC status/actions → conflict resolution → cache eviction) currently leans on 530 lines of inline tests inside `daemon.rs` and binary harnesses (`outpost-drive-daemon-harness.rs`), because the control-plane runtime is entangled with CLI options, `flock`, D-Bus, and FUSE mount lifecycles.

#### Solution (Plain-English Deepening Direction)
1. **Deepen `outpost-drive-core` with a shared Path-Status Projection module** that computes per-path and ancestor-rolled-up sync states (`Conflict` > `Error` > `Uploading` > `PendingChanges` > `AvailableOffline` > `Cached` > `OnlineOnly`) plus available context actions once from `AccountStorage` + `ContentCache`. Both IPC (`get_status_batch`/`get_actions`) and FUSE's `.outpost-drive-status.json` become thin serializers over that projection.
2. **Extract an OS-neutral Outpost Drive Runtime module** out of `outpost-drive-cli/src/daemon.rs` (either as a dedicated workspace crate `outpost-drive-runtime` or inside `outpost-drive-core`) that owns the sync/SSE supervisor, `Pending Changes` replay loop, revocation teardown, auto-cache cap eviction, and control-plane commands behind narrow seams for OS mount adapter, tray/UI host, and keystore. Keep Linux-only FUSE/D-Bus/Omarchy/Strata adapters at the edges, and shrink `outpost-drive-cli` to CLI parsing + process bootstrap.

#### Benefits (Locality, Leverage, Testability)
- **Locality**: Status priority rules and temp-ID ancestor rollups live in **one** module instead of two crates that must stay manually synchronized.
- **Leverage**: Directly unlocks **Wave 3 Windows** (`CldApi.dll`, ADR-0039) and a future desktop app: Windows plugs in its Win32 Cloud Files adapter and reuses the entire runtime, sync supervisor, revocation flow, and path-status projection instead of copying `daemon.rs`.
- **Testability**: Control-plane commands, revocation lock-vs-wipe flows, and status-rollup precedence become fast pure-Rust unit tests against in-memory mount/tray/HTTP adapters with zero FUSE or D-Bus setup.

#### Before / After Structural Sketch

```mermaid
flowchart LR
  subgraph Before["Before: CLI Owns Daemon + Duplicated Status Rollup"]
    CLI["outpost-drive-cli/daemon.rs\n(4,457 prod LOC: DaemonState,\nIPC, sync loop, eviction,\nBatchLookupContext rollup)"]
    FUSE["outpost-drive-fuse/status.rs\n(840 LOC: duplicated ancestor\nstatus rollup)"]
    STOR["outpost-drive-core/storage.rs\n(83 pub fns raw SQLite CRUD)"]
    CLI --> STOR
    FUSE --> STOR
    CLI --> FUSE
  end

  subgraph After["After: Deep Runtime + Shared Status Projection"]
    CLI2["outpost-drive-cli\n(Thin CLI & process boot)"]
    RT["Outpost Drive Runtime\n(Sync supervisor, control plane,\nrevocation, cache eviction)"]
    PROJ["Core Path-Status Projection\n(Single ancestor rollup &\naction rules)"]
    LNX["Linux FUSE / D-Bus / Tray Adapters"]
    WIN["Future Wave 3 Windows Adapter"]

    CLI2 --> RT
    RT --> PROJ
    RT --> LNX
    RT -.-> WIN
    LNX --> PROJ
  end
```

#### ADR Check
- **No ADR conflict.** Directly advances **ADR-0039**'s stated goal of keeping the Rust core clean and reusable for Wave 3 Windows and the future desktop app.

---

### Candidate 4: Calendar Invitation & Synced-Decline Provider Outbox Seam

- **Surface**: Go Server (`internal/calendar/`, `internal/syncconn/`, `internal/app/`, `internal/httpapi/mail_invitations.go`)
- **Recommendation Strength**: `Strong`
- **Churn**: `internal/calendar/events.go` (**18 commits**, 8 recent, 2,237 LOC), `internal/calendar/trash.go` (**13 commits**, 8 recent, 1,913 LOC), `internal/syncconn/outbox.go` (**6 recent commits**, 662 LOC), `internal/syncconn/push.go` (**5 recent commits**, 1,310 LOC), `internal/calendar/ports.go` (**5 recent commits**, 244 LOC), `internal/calendar/partial_trash.go` (**5 recent commits**, 1,133 LOC).

#### Files / Modules Involved
- `internal/calendar/ports.go` (244 LOC — `ProviderOutbox` grown to 7 methods, plus `InvitationMailer`, `MailInvitationLookup`, `FeedFetcher`, `SelfAddressResolver`, `EventFollowHook`)
- `internal/calendar/events.go` (2,237 LOC), `internal/calendar/trash.go` (1,913 LOC), `internal/calendar/partial_trash.go` (1,133 LOC), `internal/calendar/mail_invitations.go` (2,845 LOC)
- `internal/syncconn/outbox.go` (662 LOC) and `internal/syncconn/push.go` (1,310 LOC)
- `internal/app/syncconn_adapters.go` (113 LOC) and `internal/app/calendar_adapters.go` (232 LOC)

#### Deletion Test
- **Leaked iCalendar recomposition in `syncconn/outbox.go`**: In `syncconn/outbox.go:53-102` and `push.go:96-112`, `syncconn` reaches *back* into **10+ exported `internal/calendar` iCalendar/RSVP helpers** (`calendar.NormalizeRecurrenceID`, `calendar.WithNotifyForOccurrence`, `calendar.WithCommentForOccurrence`, `calendar.RSVPNotifyForOccurrence`, `calendar.RSVPCommentForOccurrence`, `calendar.DeclinedOverrideRecurrenceIDs`, `calendar.LoadHiddenDeclinedOccurrenceOverridesTx`, `calendar.AccountAddressTx`, `calendar.StripInternalRSVPProps`) to merge queued single-occurrence decline comments/notify preferences and strip internal transport properties before CalDAV PUT! Deleting those 4 decline-specific methods (`OnEventDeclineTx`, `OnEventTrashDeclinedLocalTx`, `OnEventRestoreDeclinedTx`, and the back-calls into `calendar.*` iCal helpers) by moving provider-payload composition into `internal/calendar` concentrates **all** RFC 5545 / declined-occurrence / Trash-suppression semantics inside `internal/calendar` and shrinks `ProviderOutbox` back to a narrow transactional outbox seam!
- **Single-adapter boilerplate in `internal/app/`**: `syncConnOutboxAdapter` (`internal/app/syncconn_adapters.go`, 113 LOC) is a 12-method late-bound pass-through over a single concrete adapter (`syncconn.Service`). Every new Calendar decline behavior has to be threaded identically across `calendar/ports.go` → `NopProviderOutbox` → `app/syncconn_adapters.go` → `syncconn/outbox.go` (4 edits for one conceptual change).

#### Problem
- **Seam erosion & inverted responsibility**: When ADR-0027 introduced `ProviderOutbox`, its job was narrow: record an atomic `dav_pushes` row in the same SQLite transaction as a local Calendar write. Since then, **Received Invitation** declines, decline-to-Trash, local-only declined Trash, Trash restore relinking, and multi-occurrence declined overrides expanded `ProviderOutbox` to **7 methods** invoked at **20+ sites** across `events.go`, `trash.go`, and `mail_invitations.go`. Worse, `syncconn/outbox.go` now encodes Calendar domain rules (merging multiple queued single-occurrence RSVP comments and `notify` flags inside VCALENDAR blobs and reading Calendar Trash overrides via `calendar.LoadHiddenDeclinedOccurrenceOverridesTx`), creating tight bidirectional conceptual coupling even though Go imports are one-way (`syncconn` → `calendar`).
- **Two-hop verification**: Verifying a synced recurring-event decline bug requires tracing `calendar/events.go` → `calendar/partial_trash.go` → `syncconn/outbox.go` (which calls back into 8 `calendar.*` functions) → `syncconn/push.go` (which calls `calendar.StripInternalRSVPProps` and `calendar.WithCommentForOccurrence`).

#### Solution (Plain-English Deepening Direction)
Pull **all** iCalendar payload composition, hidden-declined-override merging, and RSVP comment/notify reconciliation back inside `internal/calendar`, so `internal/calendar` produces the complete provider-ready mutation intent (payload + trash-link / push directive) before crossing `ProviderOutbox`. Narrow `calendar.ProviderOutbox` back to a small, stable transactional persistence seam (record push intent, link/relink trash identity, query sync state) so `internal/syncconn` stops parsing or mutating RFC 5545 RSVP properties and `internal/app/syncconn_adapters.go` shrinks proportionally.

#### Benefits (Locality, Leverage, Testability)
- **Locality**: Every rule governing recurring-series EXDATE suppression, declined-occurrence override preservation, and per-occurrence `notify`/comment merging lives in `internal/calendar` instead of straddling `calendar` and `syncconn`.
- **Leverage**: Future RSVP or Calendar Trash changes no longer force 4-file lockstep edits across `ports.go`, `NopProviderOutbox`, `app/syncconn_adapters.go`, and `syncconn/outbox.go`.
- **Testability**: Complex multi-occurrence decline payload composition can be tested directly through `internal/calendar` with a tiny fake outbox recorder, without spinning up `syncconn` push/CalDAV fixtures.

#### Before / After Structural Sketch

```mermaid
flowchart LR
  subgraph Before["Before: 7-Method Outbox + iCal Logic Leaked into syncconn"]
    CAL["internal/calendar\n(events.go, trash.go, partial_trash.go,\nmail_invitations.go — 20+ outbox calls)"]
    PORT["ProviderOutbox (7 methods)\n+ NopProviderOutbox\n+ app/syncconn_adapters.go (113 LOC)"]
    SC["internal/syncconn\n(outbox.go + push.go:\nmerges RSVP comments/notify,\nre-composes hidden overrides)"]
    CAL --> PORT --> SC
    SC -. "calls back into 10+ calendar.* iCal helpers" .-> CAL
  end

  subgraph After["After: Calendar Owns Payload Composition; Narrow Outbox Seam"]
    CAL2["internal/calendar\n(Owns all iCal/RSVP/Trash-override\ncomposition & decline merge rules)"]
    PORT2["Narrow ProviderOutbox Seam\n(Record push intent / trash link /\nread sync state)"]
    SC2["internal/syncconn\n(Pure transactional outbox\n& CalDAV/Google transport)"]
    CAL2 --> PORT2 --> SC2
  end
```

#### ADR Check
- **Refines (does not contradict) ADR-0027.** Explicitly preserves `Write Origin` (`Origin`) and the transactional SQLite `ProviderOutbox` seam. If chosen during grilling (#1495), a one-paragraph addendum to **ADR-0027** clarifying that RFC 5545 payload/override composition stays on the `calendar` side of `ProviderOutbox` is warranted — no reversal of ADR-0027.

---

### Candidate 5: Web Calendar Event Session

- **Surface**: Web (`web/src/calendar/`)
- **Recommendation Strength**: `Worth exploring`
- **Churn**: `web/src/calendar/` — **62 commits** in the last 200 (#2 highest-churn Web directory); `agenda.tsx` (**23 commits**, 2,420 LOC), `event-dialog.tsx` (**16 commits**, 2,513 LOC).

#### Files / Modules Involved
- `web/src/calendar/event-dialog.tsx` (2,513 LOC; **25 sibling `./` imports**, 9 `useState`s, 12 `useRef`s, 8 `useEffect`s, **11 modal workflow modes**: `quick`, `create`, `edit`, `quickEdit`, `duplicate`, `delete`, `details`, `editScope`, `respondScope`, `decline`, `invite`)
- `web/src/calendar/agenda.tsx` (2,420 LOC)
- 15+ extracted pure-helper micro-modules (`event-actions.ts` 605 LOC, `event-timing.ts` 354 LOC, `event-draft-store.ts` 262 LOC, `pending-deletes.ts` 255 LOC, `event-back-action.ts` 218 LOC, `attendees.ts` 216 LOC, `counter-proposal.ts` 201 LOC, `location-logic.ts` 177 LOC, `wall-fields.ts`, `quick-time.ts`, `event-mutation.ts`, `invitation-step.ts`)

#### Deletion Test
- **Classic pure-function extraction without locality**: Each helper file (`event-back-action.ts`, `wall-fields.ts`, `event-timing.ts`, `event-actions.ts`, `attendees.ts`, `location-logic.ts`) was pulled out so its pure rules could be unit-tested in isolation. Yet deleting their independent public seams and folding them behind one headless **Calendar Event Session** module concentrates **both** the pure rules *and* the 11-mode transition logic (`edit` → `editScope` → `invite` → save; `details` → `respondScope` → `decline` → Trash) in one place. Today, the real bugs hide in the glue inside `event-dialog.tsx` that decides *when* to call which helper and in what order!

#### Problem
- **Scattered concept**: Understanding a single Calendar `Event` or `Invitation` workflow (e.g., declining a recurring `Received Invitation` with a comment, or editing a `Sent Invitation` with external guests) requires jumping across 6–8 helper files *plus* tracing 2,513 lines of React state/ref transitions in `event-dialog.tsx` *plus* `agenda.tsx`.
- **Untestable transition seam**: Individual pure helpers have unit tests, yet the multi-step state transitions (draft dirty checks, scope selection, invitation-step confirmation, decline-to-Trash vs immediate delete, phone back-action dismissal) live inside React closures in `event-dialog.tsx` and require heavy DOM/React test setups to exercise.

#### Solution (Plain-English Deepening Direction)
Consolidate the Calendar `Event` editing, RSVP, decline-to-Trash, recurrence-scope, and `Invitation` confirmation rules into a single headless **Calendar Event Session** module (pure TypeScript state machine + mutation executor). Let it absorb the fragmented micro-helpers as private implementation details behind one small workflow interface (open for create/edit/details, mutate draft fields, submit/advance step, confirm scope/invitation/decline, handle back/dismiss). Both `event-dialog.tsx` and `agenda.tsx` become thin view adapters over that session.

#### Benefits (Locality, Leverage, Testability)
- **Locality**: All 11 dialog modes, draft-dirty invariants, recurrence-scope prompts, and `Sent Invitation` / `Received Invitation` rules live in one state machine rather than split between 15 helper files and 2,513 lines of JSX.
- **Leverage**: `event-dialog.tsx`, `quick-create.tsx`, and `agenda.tsx` share one cohesive event-workflow seam instead of re-combining 25 sibling imports.
- **Testability**: End-to-end multi-step workflows (create → add guest → promote to `Sent Invitation` → pick `Sending Identity` → submit; or recurring `Received Invitation` → Decline → choose occurrence scope → decline to `Trash`) become millisecond pure-TS state-machine tests.

#### Before / After Structural Sketch

```mermaid
flowchart LR
  subgraph Before["Before: 15+ Micro-Helpers + 2,513-LOC React State Machine"]
    ED["event-dialog.tsx\n(2,513 LOC, 11 modes,\n25 sibling imports)"]
    AG["agenda.tsx\n(2,420 LOC)"]
    H["15+ Pure Micro-Helpers\n(event-actions, event-timing,\nwall-fields, attendees, back-action,\nlocation-logic, draft-store, ...)"]
    ED --> H
    AG --> H
    AG --> ED
  end

  subgraph After["After: Deep Headless Calendar Event Session"]
    ED2["event-dialog.tsx\n(Thin view renderer)"]
    AG2["agenda.tsx\n(Calendar views)"]
    SES["Calendar Event Session\n(Headless state machine;\nhides timing, guests, RSVP,\nscopes, draft & mutation rules)"]
    ED2 --> SES
    AG2 --> SES
  end
```

#### ADR Check
- **No ADR conflict.** Honors **ADR-0014** and **ADR-0038**.

---

### Candidate 6: Per-App Mobile Read-Through Store

- **Surface**: Mobile (`mobile/src/storage/`, `mobile/src/screens/*/*-queries.ts`)
- **Recommendation Strength**: `Worth exploring`
- **Churn**: `mobile/src/storage/index.ts` (**21 commits**), `calendar-queries.ts` (**20 commits**, 2,750 LOC), `mail-queries.ts` (**19 commits**, 3,622 LOC), `tasks-queries.ts` (**15 commits**, 2,788 LOC), `contacts-queries.ts` (**14 commits**, 3,060 LOC), `drive-queries.ts` (2,116 LOC), `notes-queries.ts` (1,058 LOC).

#### Files / Modules Involved
- `mobile/src/storage/bulk-cache.ts` (4,275 LOC — **100 exported functions/types** covering Mail, Calendar, Contacts, Drive, Tasks tables plus `DiskFullGuard`)
- `mobile/src/storage/search-index.ts` (5,092 LOC — raw FTS5 upsert/evict helpers per `App`)
- Six screen query/cache files totaling **16,783 LOC**: `mail-queries.ts` (3,622), `contacts-queries.ts` (3,060), `tasks-queries.ts` (2,788) + `tasks-cache.ts` (866), `calendar-queries.ts` (2,750) + `calendar-cache.ts` (523), `drive-queries.ts` (2,116), `notes-queries.ts` (1,058)
- `mobile/src/sync/*-background-prefetch.ts` (6 background prefetch modules calling the same raw `bulk-cache.ts` + `search-index.ts` functions)

#### Deletion Test
- Look at `mail-queries.ts:24-45`, `calendar-queries.ts:47-63`, and `drive-queries.ts:17-34`: every screen query file imports **10–15 raw SQLite helper functions** directly from `storage/` (`upsertCached*`, `listCached*`, `deleteCached*`, `reconcileCached*`, `runWithDiskFullGuard`, `upsert*SearchItems`, `evict*SearchItems`) and hand-coordinates `cache.db` read-through, FTS5 search-index projection, `DiskFullGuard` error containment, and TanStack Query seeding (`useSeedQueryFromCache`). Deleting those 100 flat top-level SQLite exports as a public screen-facing surface and replacing them with one deep per-`App` local store seam (each hiding SQLite tables, FTS5 mirror updates, and disk-full guards inside its implementation) cuts repetitive cache-sync boilerplate across 12 callers (6 screen query modules + 6 background prefetchers).

#### Problem
- **Wide, shallow storage interface**: `bulk-cache.ts` (100 exports) and `search-index.ts` (5,092 LOC) expose table-level CRUD rather than domain-level read-through / write-through operations. Every caller — both foreground `*-queries.ts` and background `*-background-prefetch.ts` — must remember to update *both* the bulk cache table *and* the FTS5 `search-index` *and* wrap writes in `runWithDiskFullGuard` *and* enforce safe-HTML/privacy invariants.
- **No single seam for ADR-0040 SQLite-first reads**: Online SQLite-first read-through, background write-through, and FTS5 indexing were added `App` by `App`, causing subtle divergence between `calendar-cache.ts`, `tasks-cache.ts`, `mail-queries.ts`, and `drive-queries.ts`.

#### Solution (Plain-English Deepening Direction)
Replace the 100-export flat `bulk-cache.ts` + `search-index.ts` surface with cohesive per-`App` **Local Read-Through Store** modules (e.g., Mail, Calendar, Contacts, Drive, Notes, Tasks local stores sharing one internal SQLite + `DiskFullGuard` + FTS5 transaction helper). Each store hides table schemas, join-table reconciliation, disk-full containment, and FTS5 index synchronization behind a small domain interface consumed identically by both foreground screen hooks and background prefetchers.

#### Benefits (Locality, Leverage, Testability)
- **Locality**: Updating a cached `Task`, `Event`, Drive item, or Mail thread updates its bulk table and FTS5 index atomically in one module — eliminating "cached in table, missing from offline `Unified Search`" drift.
- **Leverage**: Foreground screens (`*-queries.ts`) and background prefetchers (`*-background-prefetch.ts`) share the exact same write-through and read-through seam instead of duplicating SQLite + FTS5 orchestration.
- **Testability**: Disk-full recovery, safe-HTML stripping, and FTS5 projection stay verified once at each store's interface rather than re-tested through UI query hooks.

#### Before / After Structural Sketch

```mermaid
flowchart LR
  subgraph Before["Before: 100-Export Flat Cache + Manual FTS5/Disk-Full Wiring"]
    SQ["6 Screen *-queries.ts\n(16,783 LOC)"]
    BP["6 *-background-prefetch.ts"]
    BC["storage/bulk-cache.ts\n(4,275 LOC, 100 exports)"]
    SI["storage/search-index.ts\n(5,092 LOC)"]
    SQ --> BC & SI
    BP --> BC & SI
  end

  subgraph After["After: Deep Per-App Local Read-Through Stores"]
    SQ2["6 Screen *-queries.ts\n(Thin TanStack hooks)"]
    BP2["6 *-background-prefetch.ts"]
    LS["Per-App Local Stores\n(Small domain interface;\nhides tables, FTS5 sync,\nDiskFullGuard)"]
    DB["Shared SQLite + FTS5 Core"]
    SQ2 --> LS
    BP2 --> LS
    LS --> DB
  end
```

#### ADR Check
- **No ADR conflict.** Preserves **ADR-0036** (`cache.db` disposable bulk tables + FTS5 index) and **ADR-0040** (online SQLite-first reads).

---

### Candidate 7: Unified Client Protocol Policy Gate

- **Surface**: Go Server (`internal/httpapi/`, `internal/version/`)
- **Recommendation Strength**: `Worth exploring`
- **Churn**: `internal/httpapi/mobile_protocol.go` (**26 commits** in last 400 — #3 highest-churn Go file, 364 LOC), `internal/httpapi/drive_protocol.go` (251 LOC), `internal/httpapi/oauth.go` (14 commits, 481 LOC), `internal/httpapi/router.go` (24 commits, 601 LOC).

#### Files / Modules Involved
- `internal/httpapi/mobile_protocol.go` (364 LOC)
- `internal/httpapi/drive_protocol.go` (251 LOC — copy-pasted twin that literally reuses `MobileProtocolCheckResult`, `MobileProtocolOK`, `MobileProtocolTooOld`, `MobileProtocolInvalid`, and `parseSingleMobileProtocolValues`)
- `internal/version/version.go` (67 LOC — duplicated `MobileProtocolPolicy` and `DriveProtocolPolicy` structs)
- `internal/httpapi/oauth.go` (lines 48–85 manually branching on `clientID == auth.ClientIDMobile` vs `clientID == auth.ClientIDDrive`), `internal/httpapi/router.go` (mounting two separate context middlewares)

#### Deletion Test
- Deleting `drive_protocol.go` (251 LOC) and `DriveProtocolPolicy` / `MobileProtocolPolicy` duplication in favor of **one** parameterized **Client Protocol Policy Gate** module (keyed by client profile: `outpost-mobile`, `outpost-drive`, and the future `outpost-desktop` explicitly reserved in ADR-0039) immediately removes ~250 lines of copy-pasted validation, normalization, RFC 9457 Problem construction, OAuth JSON error formatting, and OAuth redirect formatting — with zero loss of per-client policy independence!

#### Problem
- **Copy-paste drift at a high-churn security/compatibility seam**: When Outpost Drive added its parallel protocol track (ADR-0039), `drive_protocol.go` duplicated every function of `mobile_protocol.go` (`normalize*ProtocolPolicy`, `Check*ProtocolRevision`, `*ProtocolProblem`, `write*ProtocolOAuthError`, `redirect*ProtocolOAuthError`) while still leaking `MobileProtocol*` type names into Drive code. `oauth.go` and `router.go` now repeat dual-header checks and client-specific authorize/token gates inline — and a third client (`outpost-desktop`, reserved in ADR-0039) would trigger a third copy-paste.

#### Solution (Plain-English Deepening Direction)
Replace the parallel mobile/Drive protocol files with a single parameterized **Client Protocol Policy Gate** module configured by client profile (header name, query/form param name, `min_*_protocol_revision` field name, policy provider, and mutual-exclusion rule across first-party client headers). `router.go`, `oauth.go`, and `mobile_pairing.go` call one small gate interface instead of duplicating per-client branches.

#### Benefits (Locality, Leverage, Testability)
- **Locality**: Integer parsing, `1 <= Min <= Warn <= Current` normalization, dual-header rejection, `Cache-Control: no-store`, RFC 9457 `426 app_too_old` encoding, and OAuth redirect error encoding live in one module.
- **Leverage**: Adding future `outpost-desktop` (ADR-0039) becomes a single declarative client-profile entry instead of another 250-line copy-paste file and mirrored middleware chain.
- **Testability**: Table-driven tests verify every edge case (leading zeros, conflicting header/param, dual-client headers, open-redirect safety) once across all client profiles.

#### Before / After Structural Sketch

```mermaid
flowchart LR
  subgraph Before["Before: Copy-Pasted Per-Client Protocol Gates"]
    RT["router.go + oauth.go"]
    MP["mobile_protocol.go (364 LOC)\n+ MobileProtocolPolicy"]
    DP["drive_protocol.go (251 LOC)\n(reuses MobileProtocol* types!)"]
    RT --> MP & DP
  end

  subgraph After["After: Parameterized Client Protocol Policy Gate"]
    RT2["router.go + oauth.go"]
    PG["Client Protocol Policy Gate\n(One module; profiles for\nmobile, drive, future desktop)"]
    RT2 --> PG
  end
```

#### ADR Check
- **No ADR conflict.** Strictly preserves independent integer revision tracks (`mobile_protocol_revision` vs `drive_protocol_revision`) mandated by **ADR-0037** and **ADR-0039**.

---

### Candidate 8: Instance Composition Graph & Single-Adapter Glue

- **Surface**: Go Server (`internal/app/`, `internal/httpapi/router.go`)
- **Recommendation Strength**: `Speculative`
- **Churn**: `internal/app/instance.go` (**35 commits** in last 400 — #2 highest-churn Go file, 1,278 LOC), `internal/app/start_pillars.go` (**20 commits**, 484 LOC), `internal/app/start_core.go` (**16 commits**, 412 LOC), `internal/httpapi/router.go` (**24 commits**, 601 LOC).

#### Files / Modules Involved
- `internal/app/instance.go` (1,278 LOC), `start_core.go` (412 LOC), `start_pillars.go` (484 LOC), `start_foundation.go` (232 LOC), `start_jobs.go` (164 LOC), `start_runtime.go` (132 LOC)
- Single-adapter pass-through files: `internal/app/calendar_adapters.go` (232 LOC), `syncconn_adapters.go` (113 LOC), `contacts_adapters.go` (69 LOC), `dav_adapters.go` (48 LOC) — **462 LOC total**
- `internal/httpapi/router.go` (`Dependencies` struct with **35 function/collaborator fields** mirroring `Instance` getters)

#### Deletion Test
- Apply the **one-adapter rule** from `codebase-design` (*"One adapter means a hypothetical seam. Two adapters means a real one."*):
  - `contactsJobQueueAdapter` (`contacts_adapters.go`, 69 LOC) and `davAuthAdapter` (`dav_adapters.go`, 48 LOC) exist purely to avoid Go package import edges (`internal/contacts` → `internal/jobs`, `internal/dav` → `internal/auth`), not because multiple production adapters vary across them. Deleting them is only possible where package layering allows — where import cycles are real (e.g., `calendar` ↔ `mail`, `calendar` ↔ `syncconn`), the seam *is* load-bearing for acyclicity.
  - Meanwhile, `Instance.Start` (`instance.go:330-650`) relies on **15+ post-construction mutation hooks** (`SetEmbeddings`, `SetEventFollowHook`, `SetContactFollowHook`, `AddContactFollowHook`, `SetTaskDAVSyncHook`, `SetOAuthPushRelayHook`, `SetFallbackTimezone`, `syncConnOutbox.bind`, `mailFn: i.Mail`, `calendarFn: i.Calendar`) and 25+ interleaved `i.mu.Lock()/Unlock()` assignments. Much of `instance.go`'s 35-commit churn is inherent to being the composition root, which is why this candidate is honestly rated **`Speculative`**!

#### Problem
- **Implicit startup-ordering hazards**: Because collaborators are wired via late-bound `func() *T` getters and post-init `Set*` methods, calling a method before Phase 6 finishes silently returns `nil` or fails closed (e.g., `mailInvitationAdapter` returning `ErrMailUnavailable`, `syncConnOutboxAdapter` silently no-oping when unbound).
- **Ceremony on every new domain seam**: Adding one cross-App capability requires touching `Instance` fields, `Instance` getter methods, `start_*.go`, `*_adapters.go`, and `httpapi.Dependencies`.

#### Solution (Plain-English Deepening Direction)
Group the composition root's startup phases into explicit typed phase bundles (Foundation → Core → Domain Apps → Transports) so later phases receive concrete, non-nil collaborators by value rather than reaching through 35 `func() *T` closures on `httpapi.Dependencies`, and trim pure error-remapping/struct-copying single-adapter wrappers where Go's package DAG permits direct narrow imports.

#### Benefits (Locality, Leverage, Testability)
- **Locality**: Startup phase dependencies become compiler-checked instead of comment-enforced (`// Must run before startMail`).
- **Leverage**: Modest — eliminates boilerplate when wiring new features, though composition roots inherently touch many features.
- **Testability**: Smaller, phase-scoped test harnesses for HTTP/MCP/DAV without constructing all 35 `Dependencies` getters.

#### Before / After Structural Sketch

```mermaid
flowchart TB
  subgraph Before["Before: 15+ Late-Bound Set*/bind() Hooks & 35-Field Router Deps"]
    INST["app.Instance.Start (7 phases)\n+ 25 mu.Lock() publishes\n+ 15 Set*/bind() back-patches"]
    ADP["4 Single-Adapter Files (462 LOC)\ncalendar / contacts / dav / syncconn"]
    DEP["httpapi.Dependencies\n(35 func() *T lazy getters)"]
    INST --> ADP
    INST --> DEP
  end

  subgraph After["After: Typed Phase Bundles (If Worth Doing)"]
    PH["Typed Startup Phase Bundles\n(Compile-time ordering,\nfewer late-bound nil traps)"]
    DEP2["Scoped Transport Bundles\n(HTTP / DAV / MCP)"]
    PH --> DEP2
  end
```

#### ADR Check
- **No ADR conflict.** Preserves ADR-0027's package acyclicity (`calendar`/`contacts` never importing `syncconn` or `mail`).

---

## 4. Repo-Wide ADR Friction Check

Per Map #1487's standing constraint (*"Respect settled ADRs by default, high bar to revisit"*), we evaluated every candidate and high-churn hotspot against `docs/adr/`.

| ADR | Assessment | Concrete Evidence & Recommendation |
| :--- | :--- | :--- |
| **ADR-0027** (Extracted domain modules, `Write Origin`, `Provider Outbox`) | **No reversal; optional minor clarification** | Explicit `Origin` and transactional SQLite `ProviderOutbox` work well. Friction in Candidate 4 came from *drifting away* from ADR-0027's narrow `ProviderOutbox` seam by letting `syncconn/outbox.go` recompose VCALENDAR payloads and merge RSVP comments/notify flags. Candidate 4 restores ADR-0027's original intent; if chosen, add a short addendum noting RFC 5545 payload composition stays in `internal/calendar`. |
| **ADR-0036 & ADR-0039** (Four-language Drive offline write contract) | **Real friction observed — DO NOT reopen yet** | Outpost currently maintains **four independent implementations (~19,135 prod LOC)** of the identical unified offline Drive write contract (temp-ID chaining, causal dependency replay, `write_etag` chaining, S3 `202` job polling, `POST /api/v1/drive/trash/impact` active `Share Link` holds, `content_sha256` self-healing, first-class conflicts): Rust `drive/crates/outpost-drive-core/src/offline.rs` (**5,320 prod LOC**), TypeScript `mobile/src/queue/drive-replay-rules.ts` (**4,315 LOC**), Swift `mobile/modules/outpost-file-provider/ios/Core/FileProviderService.swift` (**5,880 LOC**, shared by iOS & macOS Outpost Drive), and Kotlin `mobile/modules/outpost-documents-provider/.../DocumentsProviderService.kt` (**3,620 LOC**). Every offline Drive protocol evolution touches all four engines. **Why not reopen yet:** ADR-0036's iOS `0xdead10cc` SQLite-in-App-Group crash constraint and ADR-0039's macOS App Sandbox / Swift-FFI avoidance remain technically sound. Instead of reopening the ADRs to force a cross-language Rust FFI bridge into iOS/macOS/Android extensions, mitigate drift via **shared declarative contract test vectors** (JSON scenario suites run against all 4 engines in CI) and revisit FFI only if Wave 3 Windows or v2 offline features prove the 4-way maintenance cost intolerable. |
| **ADR-0003, ADR-0035, ADR-0037, ADR-0040** | **Zero conflict** | All 8 candidates respect and directly strengthen the settled Go/React/Expo/Rust stack, dual client-compatibility policies, and Zero-Wait caching architecture. |

---

## 5. Top Recommendation & Priority Ranking

If this workstream executes **3–5 targeted deepening tracks** (after CI speed and automated hygiene guardrails land per Map #1487), we recommend prioritizing these **4 `Strong` candidates** first — one per surface, each tackling the #1 structural bottleneck in its area — plus **Candidate 7** as a fast, low-risk hygiene win:

1. **#1 Priority — Candidate 1: Mobile Workspace Runtime (`mobile/src/core/root-providers.tsx`) — `Strong`**
   - *Why first*: Highest churn in the entire repo's hand-written code (**52 commits**), largest single-function monolith (**3,725-line React function** with 35 `useEffect`s), and immediate leverage across both foreground mobile UX and headless background sync/mail-send wakeups. Unlocks fast non-React tests for Outpost's most failure-sensitive mobile invariants (splash hydration, single SQLite writer, ordered terminal wipe).
2. **#2 Priority — Candidate 2: Web Workspace Cache & Sync Session (`web/src/cache/*`, `web/src/realtime/*`, `web/src/shell/workspace.tsx`) — `Strong`**
   - *Why second*: Highest-churn Web subsystem (**65+ dir commits**) with **12 mutable module-level globals imported by 41 files**, three separate lazy-load wrappers, and privacy-critical cache-disable fence refs leaked into `WorkspaceChrome`. Deepening this removes cross-test global flakiness and puts every Zero-Wait / **Shared Device Session** invariant behind one testable seam.
3. **#3 Priority — Candidate 3: Outpost Drive Daemon Runtime & Shared Path-Status Projection (`daemon.rs`, `fuse/status.rs`, `core/storage.rs`) — `Strong`**
   - *Why third*: Eliminates the live duplicated status-rollup state machine between `outpost-drive-cli` and `outpost-drive-fuse` and pulls 4,457 lines of daemon orchestration out of the CLI crate *before* **Wave 3 Windows** (`ADR-0039`) begins — preventing a full copy-paste of `daemon.rs` on Windows.
4. **#4 Priority — Candidate 4: Calendar Invitation & Synced-Decline Provider Outbox Seam (`internal/calendar/*`, `internal/syncconn/outbox.go`, `push.go`, `app/syncconn_adapters.go`) — `Strong`**
   - *Why fourth*: Restores **ADR-0027**'s clean `ProviderOutbox` seam in Go's highest-churn domain pair (`calendar` + `syncconn`), ending bidirectional iCalendar/RSVP coupling and 4-file lockstep edits whenever Calendar `Received Invitation` or `Trash` behavior evolves.
5. **#5 Priority (Fast Optional Companion) — Candidate 7: Unified Client Protocol Policy Gate (`mobile_protocol.go` + `drive_protocol.go`) — `Worth exploring`**
   - *Why fifth*: Small, surgical, behavior-zero Go deepening that deletes ~250 lines of copy-pasted protocol-revision code right at a high-churn security seam (26 commits) before `outpost-desktop` ever arrives.

Candidates **5 (Web Calendar Event Session)** and **6 (Per-App Mobile Read-Through Store)** are solid `Worth exploring` options for a second wave or if the user wants to prioritize Calendar/Mobile query ergonomics during the [#1495](https://github.com/tumbleweedlabs/outpost/issues/1495) grilling session; **Candidate 8 (Go `internal/app` Composition Graph)** is intentionally marked `Speculative` and should only be pursued if startup-wiring friction grows further.
