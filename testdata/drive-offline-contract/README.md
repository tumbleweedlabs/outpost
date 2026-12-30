# Offline Drive JSON Contract Test Vectors

Canonical declarative wire-level contract suite for Outpost's offline Drive **Pending Changes** protocol (`ADR-0009`, `ADR-0036`, `ADR-0039`). Every offline Drive engine — desktop **Outpost Drive** (Rust), the Mobile app queue (TypeScript), the iOS Files app extension (Swift `.mobile`), and the Android DocumentsProvider extension (Kotlin) — executes this shared suite directly through thin conformance adapters, while Go validates every vector against JSON Schema Draft 2020-12, committed `api/openapi.json`, and the server's real RFC 9457 error mappers.

## Directory Layout & Auto-Discovery

- `schema.json` — JSON Schema Draft 2020-12 defining the 5-section vector format. Uses explicit regex `pattern` constraints (never `format` assertions) for UUIDs, RFC 3339 UTC timestamps, strong ETags, and SHA-256 hex digests because Go's `github.com/google/jsonschema-go` does not enforce `format`.
- `vectors/*.json` — Single-purpose scenario files auto-discovered in lexicographical filename order. **Never create a `manifest.json`:** every file's `metadata.id` must be unique and match its filename stem (without `.json`).

## 5-Section Vector Format

1. **`metadata`**: `id`, `title`, `description`, `tier`, plus optional `capabilities`, `upload_limits`, `device_name`, and `now`.
   - **`capabilities` default:** When omitted, adapters advertise the full modern Instance capability set (`instanceCapabilities()`, including `drive_write_etag`, `drive_mutation_preconditions`, `drive_content_sha256`, and `drive_device_attribution`). Vectors testing older servers (such as `mobile_capability_gate`) pass an explicit restricted list.
   - **`upload_limits` default:** When omitted, adapters keep their normal production upload limits (`simple_upload_max_bytes` ≥ 5 MiB so small vector payloads use simple upload unless overridden). `upload_limits.simple_upload_max_bytes` is allowed in any tier so sub-kilobyte payloads can exercise real `tus` routing. `upload_limits.tus_chunk_size_bytes` is **restricted to `tier: "tus_wire"`** (enforced by `schema.json` and the Go validator) because only Rust, TypeScript, and Swift's streaming `tus` uploader expose configurable chunk sizes.
   - **`now` default:** Deterministic UTC clock seed (defaults to `2026-12-01T12:00:00Z` when omitted).
2. **`initial_state`**: Known `remote_items`, `staged_files` (UTF-8 or base64 bytes, with optional `content_sha256` checked against the real digest by Go), and queued `pending_changes` referencing server IDs (`itm_...`) or engine-neutral logical temp IDs (`tmp_...`).
   - **Queue order:** `initial_state.pending_changes` array order **is** the user's enqueue order (prerequisites precede dependents). Adapters enqueue items in array order.
3. **`scripted_server`**:
   - `bindings`: Maps each logical temp ID (`tmp_...`) to the server-assigned ID (`itm_...`) returned when created. Stubs and expectations reference `{{tmp_...}}`, which adapters and the Go validator expand deterministically from `bindings`.
   - `stubs`: Ordered HTTP/`tus` matchers (`when` -> `respond` or `network_error`), evaluated in array order. Each stub matches `times` times (default `1`) unless `repeat: true` is set. An optional `after_stub` gates a stub so it remains inactive until the named stub has matched at least once — place later-phase repeatable `GET` stubs (for example `after_stub: "move_s3_202"`) ahead of earlier-phase `GET` stubs so legitimate observational reads never consume or outpace a later mutation. `when.query` uses **subset matching**: listed query parameters must match exactly while extra client query parameters (such as `show_hidden` or `limit`) are ignored, except that on `POST /api/v1/drive/items/upload` omitting `collision` in `when.query` means `create_only` (adapters must reject unexpected `collision=replace` or `collision=keep_both` on create-only/conflict-copy stubs). Unmatched mutating requests fail the test unless `observational_defaults.strict_unmatched_mutations` is explicitly `false`.
   - `job_transitions`: Transport-agnostic S3 `202 Accepted` async job lifecycles (`job_id`, `kind`, `operation`, optional `min_job_lookups`, and ordered `steps`). Rust's loopback test server maps transitions to SSE (`GET /api/v1/events?pillars=drive`) + `GET /api/v1/jobs/{id}`, while TypeScript, Swift, and Kotlin poll `GET /api/v1/jobs/{id}`. When `min_job_lookups` is set, adapters assert at least that many `GET /api/v1/jobs/{id}` lookups occurred before reconciliation/completion.
   - `observational_defaults`: Built-in fallback responses for valid observational reads (`GET /api/v1/drive/jobs`, `GET /api/v1/drive/items/{id}`) so adapters never fail on legitimate auxiliary reads.
4. **`actions`** *(optional)*: Ordered steps for multi-phase scenarios — `drain_until_quiescent` (with optional `max_passes` and intermediate `expect`), `confirm_share_link_hold`, `cancel_share_link_hold`, `resolve_conflict` (`keep_mine` | `keep_server` | `keep_both`), and `upgrade_capabilities`. When omitted, adapters run a single `drain_until_quiescent`.
5. **`expected`**: Purely behavioral outcome assertions (at least one property required):
   - `request_order` (`before` / `after` causal edges — independent subtrees omit edges and may execute in any order), `must_call` (requiring `calls` or `min_calls`/`max_calls`), and `must_not_call`.
   - `header_invariants`: `header_equals`, `header_present`, `header_absent`, `json_field_equals` (for `expected_write_etag` in transfer/trash JSON bodies), `idempotency_key_reused`, and `idempotency_key_rotated`.
   - `change_outcomes`: Per-change status, or `engine_class_outcome` splitting `interactive` (Rust, TypeScript → e.g. `parked_failed`) vs. `headless_extension` (Swift, Kotlin → e.g. `retained_retryable`), plus optional `job_id_cleared` and `idempotency_key_rotated`.
   - `conflicts` / `expect_no_conflicts`: Abstracted **Sync Conflict** outcomes (`version_conflict`, `edit_vs_remote_delete`, `name_collision`, `move_conflict`, `trash_conflict`) with device attribution (`last_modified_device_name`, `last_modified_source`) and `stranded_children`. For `name_collision` (including rename and move `409 already_exists`), `remote_write_etag`, `last_modified_device_name`, and `last_modified_source` carry the **colliding server item's** metadata at the target path/parent, not the local source item's metadata.
   - `share_link_holds`: Active **Share Link** hold lifecycle (`held`, `confirmed_revoked`, `cancelled_kept`, `absent`) and surfaced `active_share_count`.
   - `final_items`: Post-drain local item metadata, logical-to-server ID mappings, `write_etag`, `content_sha256`, `trashed`, `tags`, and `conflict_copy_of`.
   - `instance_reachable`: Asserts whether the client still considers the **Instance** reachable (for example, `true` after `409 storage_job_conflict`).

## Strict Zero-Skip Conformance Tiers

Every adapter discovers all `vectors/*.json`, fails if the directory is empty or contains an unknown `tier`, and executes **100% of vectors in its declared tiers with zero per-vector skip lists**:

| Tier | Engines | Scope |
| --- | --- | --- |
| `core_replay` | Rust, TypeScript, Swift (`.mobile`), Kotlin | Core offline replay, causal ordering, `write_etag` chaining, `tus` threshold/412/409 routing, S3 `202` jobs & `409 storage_job_conflict`, Share Link holds & fail-closed preflights, self-heal, path-ETag recovery, and conflict staging |
| `tus_wire` | Rust, TypeScript, Swift streaming `tus` uploader | Multi-chunk `tus` wire recovery (`409 upload_offset_mismatch` → `HEAD` resync; `404` session expiry → rotate `Idempotency-Key` & restart) |
| `conflict_resolution` | Rust, TypeScript | Interactive **Sync Conflict** resolution (**Keep mine**, **Keep the server's**, **Keep both**, conflict-copy naming rules, and chain unblocking) |
| `mobile_capability_gate` | TypeScript, Swift (`.mobile`), Kotlin | Two-phase `drive_mutation_preconditions` hold and post-upgrade release |

## `fault_injection` Rules

- **Default (`fault_injection: false` / omitted):** Every stub is validated by Go (`make check-drive-offline-contract`) against committed `api/openapi.json` (route, method, query params & values, headers, `tus_metadata` keys, request fields, response status, response headers, response schema) and the real RFC 9457 error `code`s and extension fields emitted by in-package Go error mappers (`mapDriveError`, `uploadProblem`, `tusProblem`, `checkTUSVersion`, `mapSharesError`, and real `tus`/upload/jobs handlers).
- **Synthetic faults (`fault_injection: true`):** Explicitly exempts response status/headers/body (and permits `network_error`) for intentional out-of-spec server or proxy faults such as `405`/`501`/`410` on `POST /api/v1/drive/trash/impact`, malformed JSON or missing-count `200` bodies, or dropped connections. **Route and method matching against `api/openapi.json` is still enforced** so typos in paths or methods never slip through.

## `drain_until_quiescent`, Clock Advancement & Adapter Invariants

- **Bounded quiescent drain & terminal-for-this-drain states:** Each `drain_until_quiescent` action runs replay passes (with a strict pass cap, default 16, and **zero wall-clock sleeps**) until a pass sends no mutating request (or drives no further job/state transition) and makes no observable change to local item state, conflict state, Share Link hold state, or pending-change outcomes. Any change that transitions to a terminal-for-this-drain outcome (`completed`, `conflict`, `held_share_link`, `held_capability`, `held_preflight`, `parked_failed`, or `retained_retryable` — such as a non-conflict S3 job failure, fail-closed preflight hold, or `412 tus_version_unsupported`) is **not** re-attempted again within the same `drain_until_quiescent` action. Only in-flight transient backoff retries (such as `409 storage_job_conflict`) or newly unblocked dependents/active S3 jobs trigger another pass in the same drain.
- **Deterministic fake clock & timestamps:** Adapters seed their fake clock **and** the initial `created_at` / `local_modified_at` timestamps of `initial_state.pending_changes` from `metadata.now` (default `2026-12-01T12:00:00Z`) so conflict-copy filenames (`<stem> (Conflict from <device> <YYYY-MM-DD>).<ext>`) are deterministic. Between passes of `drain_until_quiescent`, whenever an active transient retry backoff (for example `409 storage_job_conflict`) or S3 job poll timer is scheduled in the future, the adapter advances its deterministic fake clock directly to the next scheduled retry/poll instant (zero real sleeps).
- **Non-revoked post-refresh `401` and content verification:** In `13-trash-impact-preflight-fail-closed`, adapters simulate a non-revoked post-refresh `401` without issuing unstubbed token-refresh HTTP requests against the scripted Drive server (so the queued Trash is retained and the pass stops without triggering `ADR-0036`'s revoked-auth terminal wipe). When `expected.final_items` specifies `content_utf8` or `content_sha256` (such as conflict-copy uploads in `23`/`24` or **Keep the server's** restoration in `22`), adapters verify the actual uploaded or locally restored bytes (marking `remote_items` available offline when required by the engine, such as Rust's **Keep the server's** restoration path).
- **Logical ID translation:** Each adapter translates `tmp_*` IDs in `initial_state.pending_changes` to its own native temporary-ID format (for example `local_...`, `local_drv_...`, `pending:...`) and maps them back to `tmp_*` when evaluating `expected` assertions.
- **Behavior only, never internals:** Adapters assert only observable wire requests, headers, conflicts, holds, retention classes, and final item state — never internal SQLite table names or queue-row residency (Rust/TypeScript retain conflicted items in-queue while Swift/Kotlin evict them into hand-off envelopes per `ADR-0036`).
- **Exercise real error mappers:** Adapters must feed scripted HTTP status codes and RFC 9457 JSON bodies through each engine's production error-to-outcome mapper (for example, iOS's background `tus` event dispatcher and Kotlin's HTTP/`tus` status mapper) rather than bypassing them with test-only shortcut outcomes.

## Running Validation Locally

```sh
make check-drive-offline-contract
go test -race ./internal/httpapi
```
