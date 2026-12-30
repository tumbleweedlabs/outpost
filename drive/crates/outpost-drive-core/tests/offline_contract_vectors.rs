//! Shared Offline Drive JSON Contract Test Vector conformance adapter for Rust
//! (`outpost-drive-core`, Ticket #1614 / Spec #1597).
//!
//! Auto-discovers every `testdata/drive-offline-contract/vectors/*.json` file in
//! lexicographical order, asserts the catalog is non-empty, fails on unknown tiers,
//! and executes 100% of all Rust-tier vectors (`core_replay`, `tus_wire`,
//! `conflict_resolution`) with zero per-vector skips, zero new mock HTTP traits in
//! production code, and zero wall-clock sleeps.

#![allow(clippy::unwrap_used, clippy::expect_used)]

use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, OpenOptions};
use std::io::Write as _;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use base64::engine::general_purpose::STANDARD as BASE64_STD;
use base64::Engine as _;
use outpost_drive_core::adapter::{ContentStore, LocalContentStore};
use outpost_drive_core::config::{AccountKey, DeviceMetadata, DriveClientConfig, InstanceUrl};
use outpost_drive_core::content::Clock;
use outpost_drive_core::http::DriveHttpClient;
use outpost_drive_core::offline::{
    parse_rfc3339_unix_secs, ConflictResolution, ConflictResolutionOutcome, OfflineWriteEngine,
    ReplayConfig, ReplayStepOutcome, TrashImpactResolution, CONFLICT_REASON_EDIT_VS_REMOTE_DELETE,
    CONFLICT_REASON_NAME_COLLISION, CONFLICT_REASON_TRASH_SHARE_LINK_IMPACT,
    CONFLICT_REASON_VERSION, DEFAULT_SIMPLE_UPLOAD_MAX_BYTES, DEFAULT_TUS_CHUNK_BYTES,
    LOCAL_TEMP_ID_PREFIX, OP_CREATE_FILE, OP_CREATE_FOLDER, OP_EDIT, OP_MOVE, OP_RENAME, OP_TRASH,
    STATE_CONFLICT, STATE_FAILED, STATE_IN_PROGRESS, STATE_QUEUED, STATE_TRASH_IMPACT_HOLD,
    STATE_WAITING_JOB,
};
use outpost_drive_core::storage::{
    AccountStorage, AvailableOfflineMark, ConflictRecord, OfflineFileRecord, PendingChangeRecord,
    RemoteDriveItem, StorageRoots,
};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::broadcast;

const DEFAULT_NOW_RFC3339: &str = "2026-12-01T12:00:00Z";
const DEFAULT_MAX_DRAIN_PASSES: usize = 16;
const CONTRACT_ACCESS_TOKEN: &str = "contract-vector-access-token";

// ---------------------------------------------------------------------------
// Declarative contract vector JSON schema types
// ---------------------------------------------------------------------------

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct ContractVector {
    metadata: VectorMetadata,
    initial_state: InitialState,
    scripted_server: ScriptedServer,
    #[serde(default)]
    actions: Option<Vec<Action>>,
    expected: ExpectedOutcome,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct VectorMetadata {
    id: String,
    #[allow(dead_code)]
    title: String,
    #[allow(dead_code)]
    description: String,
    tier: String,
    #[allow(dead_code)]
    #[serde(default)]
    capabilities: Option<Vec<String>>,
    #[serde(default)]
    upload_limits: Option<UploadLimits>,
    #[serde(default)]
    device_name: Option<String>,
    #[serde(default)]
    now: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct UploadLimits {
    #[serde(default)]
    simple_upload_max_bytes: Option<u64>,
    #[serde(default)]
    tus_chunk_size_bytes: Option<usize>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct InitialState {
    #[serde(default)]
    remote_items: Vec<InitialRemoteItem>,
    #[serde(default)]
    staged_files: Vec<InitialStagedFile>,
    pending_changes: Vec<InitialPendingChange>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
struct InitialRemoteItem {
    id: String,
    #[serde(default)]
    parent_id: Option<String>,
    name: String,
    kind: String,
    #[serde(default)]
    size_bytes: Option<i64>,
    path: String,
    #[serde(default)]
    mime_type: Option<String>,
    #[serde(default)]
    write_etag: Option<String>,
    #[serde(default)]
    content_sha256: Option<String>,
    #[serde(default)]
    content_utf8: Option<String>,
    #[serde(default)]
    content_base64: Option<String>,
    #[serde(default)]
    modified_at: Option<String>,
    #[serde(default)]
    last_modified_device_name: Option<String>,
    #[serde(default)]
    last_modified_source: Option<String>,
    #[serde(default)]
    starred: bool,
    #[serde(default)]
    hidden: bool,
    #[allow(dead_code)]
    #[serde(default)]
    tags: Vec<String>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct InitialStagedFile {
    #[serde(rename = "ref")]
    ref_name: String,
    #[serde(default)]
    content_utf8: Option<String>,
    #[serde(default)]
    content_base64: Option<String>,
    #[serde(default)]
    content_sha256: Option<String>,
    #[allow(dead_code)]
    #[serde(default)]
    mime_type: Option<String>,
}

impl InitialStagedFile {
    fn decoded_bytes(&self) -> Vec<u8> {
        if let Some(utf8) = &self.content_utf8 {
            utf8.as_bytes().to_vec()
        } else if let Some(b64) = &self.content_base64 {
            BASE64_STD
                .decode(b64)
                .unwrap_or_else(|e| panic!("invalid base64 in staged file {}: {e}", self.ref_name))
        } else {
            panic!(
                "staged file {} missing content_utf8/content_base64",
                self.ref_name
            );
        }
    }
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
struct InitialPendingChange {
    id: String,
    op: String,
    item_id: String,
    #[serde(default)]
    parent_id: Option<String>,
    #[serde(default)]
    destination_parent_id: Option<String>,
    #[serde(default)]
    name: Option<String>,
    #[allow(dead_code)]
    #[serde(default)]
    previous_name: Option<String>,
    #[serde(default)]
    staged_file_ref: Option<String>,
    #[serde(default)]
    base_write_etag: Option<String>,
    #[serde(default)]
    base_content_sha256: Option<String>,
    #[serde(default)]
    idempotency_key: Option<String>,
    #[serde(default)]
    share_link_confirmed: Option<bool>,
    #[serde(default)]
    existing_job_id: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct ScriptedServer {
    #[serde(default)]
    bindings: BTreeMap<String, String>,
    stubs: Vec<ServerStub>,
    #[serde(default)]
    job_transitions: Vec<JobTransition>,
    #[serde(default)]
    observational_defaults: Option<ObservationalDefaults>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
struct ServerStub {
    id: String,
    #[serde(default)]
    after_stub: Option<String>,
    when: StubMatch,
    #[serde(default)]
    times: Option<usize>,
    #[serde(default)]
    repeat: bool,
    #[allow(dead_code)]
    #[serde(default)]
    fault_injection: bool,
    #[serde(default)]
    network_error: Option<String>,
    #[serde(default)]
    respond: Option<StubResponse>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
struct StubMatch {
    method: String,
    path: String,
    #[serde(default)]
    query: BTreeMap<String, String>,
    #[serde(default)]
    headers: BTreeMap<String, String>,
    #[serde(default)]
    body_json: Option<Value>,
    #[serde(default)]
    tus_metadata: BTreeMap<String, String>,
    #[serde(default)]
    upload_length: Option<u64>,
    #[serde(default)]
    upload_offset: Option<u64>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
struct StubResponse {
    status: u16,
    #[serde(default)]
    headers: BTreeMap<String, String>,
    #[serde(default)]
    body_json: Option<Value>,
    #[serde(default)]
    body_raw: Option<String>,
    #[serde(default)]
    body_base64: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
struct JobTransition {
    job_id: String,
    kind: String,
    #[allow(dead_code)]
    #[serde(default)]
    operation: Option<String>,
    #[allow(dead_code)]
    #[serde(default)]
    item_name: Option<String>,
    #[serde(default)]
    min_job_lookups: Option<usize>,
    steps: Vec<JobStep>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
struct JobStep {
    #[serde(default)]
    status: Option<String>,
    #[serde(default)]
    http_status: Option<u16>,
    #[allow(dead_code)]
    #[serde(default)]
    fault_injection: bool,
    #[serde(default)]
    error_code: Option<String>,
    #[serde(default)]
    attempts: Option<i64>,
    #[serde(default)]
    max_attempts: Option<i64>,
    #[serde(default)]
    last_error: Option<String>,
    #[serde(default)]
    progress: Option<Value>,
    #[serde(default)]
    repeat: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
struct ObservationalDefaults {
    #[serde(default)]
    drive_jobs: Option<Vec<Value>>,
    #[serde(default)]
    items: Option<Vec<Value>>,
    #[serde(default)]
    strict_unmatched_mutations: Option<bool>,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case", deny_unknown_fields)]
enum Action {
    DrainUntilQuiescent {
        #[serde(default)]
        max_passes: Option<usize>,
        #[serde(default)]
        expect: Option<ExpectedOutcome>,
    },
    ConfirmShareLinkHold {
        item_id: String,
    },
    CancelShareLinkHold {
        item_id: String,
    },
    ResolveConflict {
        item_id: String,
        resolution: String,
        #[serde(default)]
        device_name: Option<String>,
    },
    UpgradeCapabilities {
        #[allow(dead_code)]
        capabilities: Vec<String>,
    },
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct ExpectedOutcome {
    #[serde(default)]
    request_order: Vec<OrderEdge>,
    #[serde(default)]
    must_call: Vec<CallCountExpectation>,
    #[serde(default)]
    must_not_call: Vec<ForbiddenCall>,
    #[serde(default)]
    header_invariants: Vec<HeaderInvariant>,
    #[serde(default)]
    change_outcomes: Vec<ChangeOutcome>,
    #[serde(default)]
    conflicts: Vec<ConflictExpectation>,
    #[serde(default)]
    expect_no_conflicts: Option<bool>,
    #[serde(default)]
    share_link_holds: Vec<ShareLinkHoldExpectation>,
    #[serde(default)]
    final_items: Vec<FinalItemExpectation>,
    #[serde(default)]
    instance_reachable: Option<bool>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct OrderEdge {
    before: String,
    #[serde(default)]
    before_occurrence: Option<usize>,
    after: String,
    #[serde(default)]
    after_occurrence: Option<usize>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct CallCountExpectation {
    stub_id: String,
    #[serde(default)]
    calls: Option<usize>,
    #[serde(default)]
    min_calls: Option<usize>,
    #[serde(default)]
    max_calls: Option<usize>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct ForbiddenCall {
    method: String,
    path: String,
}

#[derive(Debug, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
enum HeaderInvariant {
    HeaderEquals {
        stub_id: String,
        #[serde(default)]
        occurrence: Option<usize>,
        header: String,
        value: String,
    },
    HeaderPresent {
        stub_id: String,
        #[serde(default)]
        occurrence: Option<usize>,
        header: String,
    },
    HeaderAbsent {
        stub_id: String,
        #[serde(default)]
        occurrence: Option<usize>,
        header: String,
    },
    JsonFieldEquals {
        stub_id: String,
        #[serde(default)]
        occurrence: Option<usize>,
        path: String,
        value: Value,
    },
    IdempotencyKeyReused {
        first_stub_id: String,
        #[serde(default)]
        first_occurrence: Option<usize>,
        second_stub_id: String,
        #[serde(default)]
        second_occurrence: Option<usize>,
    },
    IdempotencyKeyRotated {
        first_stub_id: String,
        #[serde(default)]
        first_occurrence: Option<usize>,
        second_stub_id: String,
        #[serde(default)]
        second_occurrence: Option<usize>,
    },
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct ChangeOutcome {
    change_id: String,
    #[serde(default)]
    status: Option<String>,
    #[serde(default)]
    engine_class_outcome: Option<EngineClassOutcome>,
    #[serde(default)]
    job_id_cleared: Option<bool>,
    #[serde(default)]
    idempotency_key_rotated: Option<bool>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct EngineClassOutcome {
    interactive: String,
    #[allow(dead_code)]
    headless_extension: String,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct ConflictExpectation {
    item_id: String,
    kind: String,
    #[serde(default)]
    state: Option<String>,
    #[serde(default)]
    remote_write_etag: Option<String>,
    #[serde(default)]
    last_modified_device_name: Option<String>,
    #[serde(default)]
    last_modified_source: Option<String>,
    #[serde(default)]
    stranded_children: Option<Vec<String>>,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct ShareLinkHoldExpectation {
    item_id: String,
    state: String,
    #[serde(default)]
    active_share_count: Option<u64>,
}

fn deserialize_nullable_option<'de, D>(
    deserializer: D,
) -> std::result::Result<Option<Option<String>>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Ok(Some(Option::<String>::deserialize(deserializer)?))
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
struct FinalItemExpectation {
    #[serde(default)]
    logical_id: Option<String>,
    #[serde(default)]
    server_id: Option<String>,
    #[serde(default, deserialize_with = "deserialize_nullable_option")]
    parent_id: Option<Option<String>>,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    kind: Option<String>,
    #[serde(default)]
    write_etag: Option<String>,
    #[serde(default)]
    content_sha256: Option<String>,
    #[serde(default)]
    content_utf8: Option<String>,
    #[serde(default)]
    trashed: Option<bool>,
    #[serde(default)]
    tags: Option<Vec<String>>,
    #[serde(default)]
    conflict_copy_of: Option<String>,
}

fn parse_contract_vector(raw_json: &str, path: &Path) -> ContractVector {
    serde_json::from_str(raw_json)
        .unwrap_or_else(|e| panic!("failed to parse vector {}: {e}", path.display()))
}

// ---------------------------------------------------------------------------
// Template expansion (`{{tmp_...}}` -> bound server IDs)
// ---------------------------------------------------------------------------

fn expand_template_str(input: &str, bindings: &BTreeMap<String, String>) -> String {
    let mut out = String::with_capacity(input.len());
    let mut rest = input;
    while let Some(start) = rest.find("{{") {
        out.push_str(&rest[..start]);
        let after_open = &rest[start + 2..];
        let Some(end) = after_open.find("}}") else {
            out.push_str(&rest[start..]);
            return out;
        };
        let key = &after_open[..end];
        let val = bindings.get(key).unwrap_or_else(|| {
            panic!("unresolved template placeholder {{{{{key}}}}} in scripted_server")
        });
        out.push_str(val);
        rest = &after_open[end + 2..];
    }
    out.push_str(rest);
    out
}

fn expand_template_value(value: &Value, bindings: &BTreeMap<String, String>) -> Value {
    match value {
        Value::String(s) => Value::String(expand_template_str(s, bindings)),
        Value::Array(arr) => Value::Array(
            arr.iter()
                .map(|item| expand_template_value(item, bindings))
                .collect(),
        ),
        Value::Object(map) => {
            let mut out = serde_json::Map::with_capacity(map.len());
            for (k, v) in map {
                let expanded_k = expand_template_str(k, bindings);
                out.insert(expanded_k, expand_template_value(v, bindings));
            }
            Value::Object(out)
        }
        other => other.clone(),
    }
}

fn expand_stub(stub: &ServerStub, bindings: &BTreeMap<String, String>) -> ServerStub {
    let mut expanded = stub.clone();
    expanded.when.path = expand_template_str(&stub.when.path, bindings);
    expanded.when.query = stub
        .when
        .query
        .iter()
        .map(|(k, v)| {
            (
                expand_template_str(k, bindings),
                expand_template_str(v, bindings),
            )
        })
        .collect();
    expanded.when.headers = stub
        .when
        .headers
        .iter()
        .map(|(k, v)| (k.clone(), expand_template_str(v, bindings)))
        .collect();
    expanded.when.tus_metadata = stub
        .when
        .tus_metadata
        .iter()
        .map(|(k, v)| (k.clone(), expand_template_str(v, bindings)))
        .collect();
    expanded.when.body_json = stub
        .when
        .body_json
        .as_ref()
        .map(|v| expand_template_value(v, bindings));
    if let Some(resp) = &stub.respond {
        let mut r = resp.clone();
        r.headers = resp
            .headers
            .iter()
            .map(|(k, v)| (k.clone(), expand_template_str(v, bindings)))
            .collect();
        r.body_json = resp
            .body_json
            .as_ref()
            .map(|v| expand_template_value(v, bindings));
        r.body_raw = resp
            .body_raw
            .as_ref()
            .map(|s| expand_template_str(s, bindings));
        expanded.respond = Some(r);
    }
    expanded
}

// ---------------------------------------------------------------------------
// Deterministic clock
// ---------------------------------------------------------------------------

struct FixedClock(i64);

impl Clock for FixedClock {
    fn now_unix_secs(&self) -> i64 {
        self.0
    }
}

fn sha256_hex(bytes: &[u8]) -> String {
    let digest = Sha256::digest(bytes);
    let mut hex = String::with_capacity(64);
    for b in digest {
        use std::fmt::Write as _;
        let _ = write!(&mut hex, "{b:02x}");
    }
    hex
}

// ---------------------------------------------------------------------------
// In-process plain-HTTP + SSE loopback server (`tokio::net::TcpListener`)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
struct RecordedRequest {
    order_idx: usize,
    stub_id: Option<String>,
    method: String,
    path: String,
    query: BTreeMap<String, String>,
    headers: BTreeMap<String, String>,
    body: Vec<u8>,
}

#[derive(Debug, Clone)]
enum SseOutMsg {
    JobUpdated(String),
    CloseStream,
}

#[derive(Debug)]
struct JobRuntimeState {
    spec: JobTransition,
    step_idx: usize,
    lookups: usize,
}

struct LoopbackServerState {
    stubs: Vec<ServerStub>,
    stub_match_counts: BTreeMap<String, usize>,
    jobs: BTreeMap<String, JobRuntimeState>,
    observational_drive_jobs: Vec<Value>,
    observational_items: BTreeMap<String, Value>,
    remote_item_bytes: BTreeMap<String, Vec<u8>>,
    strict_unmatched_mutations: bool,
    recorded_requests: Vec<RecordedRequest>,
    unmatched_mutations: Vec<String>,
    committed_upload_server_ids: BTreeSet<String>,
    uploaded_bytes_by_server_id: BTreeMap<String, Vec<u8>>,
    tus_buffers: BTreeMap<String, Vec<u8>>,
    sse_tx: broadcast::Sender<SseOutMsg>,
}

struct LoopbackServer {
    base_url: String,
    state: Arc<Mutex<LoopbackServerState>>,
    handle: tokio::task::JoinHandle<()>,
}

impl Drop for LoopbackServer {
    fn drop(&mut self) {
        self.handle.abort();
    }
}

impl LoopbackServer {
    async fn start(vector: &ContractVector) -> Self {
        let bindings = &vector.scripted_server.bindings;
        let expanded_stubs: Vec<ServerStub> = vector
            .scripted_server
            .stubs
            .iter()
            .map(|s| expand_stub(s, bindings))
            .collect();

        let mut jobs = BTreeMap::new();
        for jt in &vector.scripted_server.job_transitions {
            jobs.insert(
                jt.job_id.clone(),
                JobRuntimeState {
                    spec: jt.clone(),
                    step_idx: 0,
                    lookups: 0,
                },
            );
        }

        let mut observational_items = BTreeMap::new();
        let mut remote_item_bytes = BTreeMap::new();
        for item in &vector.initial_state.remote_items {
            let mut obj = json!({
                "id": item.id,
                "name": item.name,
                "kind": item.kind,
                "size_bytes": item.size_bytes.unwrap_or(0),
                "path": item.path,
                "starred": item.starred,
                "hidden": item.hidden,
            });
            if let Some(pid) = &item.parent_id {
                obj["parent_id"] = Value::String(pid.clone());
            }
            if let Some(mime) = &item.mime_type {
                obj["mime_type"] = Value::String(mime.clone());
            }
            if let Some(etag) = &item.write_etag {
                obj["write_etag"] = Value::String(etag.clone());
            }
            if let Some(sha) = &item.content_sha256 {
                obj["content_sha256"] = Value::String(sha.clone());
            }
            if let Some(m) = &item.modified_at {
                obj["modified_at"] = Value::String(m.clone());
            }
            if let Some(d) = &item.last_modified_device_name {
                obj["last_modified_device_name"] = Value::String(d.clone());
            }
            if let Some(src) = &item.last_modified_source {
                obj["last_modified_source"] = Value::String(src.clone());
            }
            observational_items.insert(item.id.clone(), obj);

            if let Some(utf8) = &item.content_utf8 {
                remote_item_bytes.insert(item.id.clone(), utf8.as_bytes().to_vec());
            } else if let Some(b64) = &item.content_base64 {
                let bytes = BASE64_STD.decode(b64).expect("valid base64");
                remote_item_bytes.insert(item.id.clone(), bytes);
            }
        }

        let obs = vector.scripted_server.observational_defaults.as_ref();
        if let Some(items) = obs.and_then(|o| o.items.as_ref()) {
            for raw_item in items {
                let expanded = expand_template_value(raw_item, bindings);
                if let Some(id) = expanded.get("id").and_then(Value::as_str) {
                    observational_items.insert(id.to_string(), expanded);
                }
            }
        }

        let observational_drive_jobs = obs
            .and_then(|o| o.drive_jobs.as_ref())
            .map(|list| {
                list.iter()
                    .map(|v| expand_template_value(v, bindings))
                    .collect()
            })
            .unwrap_or_default();

        let strict_unmatched_mutations = obs
            .and_then(|o| o.strict_unmatched_mutations)
            .unwrap_or(true);

        let (sse_tx, _) = broadcast::channel::<SseOutMsg>(64);

        let state = Arc::new(Mutex::new(LoopbackServerState {
            stubs: expanded_stubs,
            stub_match_counts: BTreeMap::new(),
            jobs,
            observational_drive_jobs,
            observational_items,
            remote_item_bytes,
            strict_unmatched_mutations,
            recorded_requests: Vec::new(),
            unmatched_mutations: Vec::new(),
            committed_upload_server_ids: BTreeSet::new(),
            uploaded_bytes_by_server_id: BTreeMap::new(),
            tus_buffers: BTreeMap::new(),
            sse_tx,
        }));

        let listener = TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind loopback TcpListener");
        let addr = listener.local_addr().expect("local_addr");
        let state_clone = Arc::clone(&state);

        let handle = tokio::spawn(async move {
            loop {
                let Ok((stream, _)) = listener.accept().await else {
                    break;
                };
                let st = Arc::clone(&state_clone);
                tokio::spawn(async move {
                    handle_connection(stream, st).await;
                });
            }
        });

        Self {
            base_url: format!("http://{addr}"),
            state,
            handle,
        }
    }

    fn recorded_requests(&self) -> Vec<RecordedRequest> {
        self.state.lock().unwrap().recorded_requests.clone()
    }

    fn mutating_request_count(&self) -> usize {
        self.state
            .lock()
            .unwrap()
            .recorded_requests
            .iter()
            .filter(|r| is_mutating_method(&r.method))
            .count()
    }

    fn unmatched_mutations(&self) -> Vec<String> {
        self.state.lock().unwrap().unmatched_mutations.clone()
    }

    fn job_lookup_count(&self, job_id: &str) -> usize {
        self.state
            .lock()
            .unwrap()
            .jobs
            .get(job_id)
            .map(|j| j.lookups)
            .unwrap_or(0)
    }

    fn uploaded_bytes(&self, server_id: &str) -> Option<Vec<u8>> {
        self.state
            .lock()
            .unwrap()
            .uploaded_bytes_by_server_id
            .get(server_id)
            .cloned()
    }

    fn was_uploaded(&self, server_id: &str) -> bool {
        self.state
            .lock()
            .unwrap()
            .committed_upload_server_ids
            .contains(server_id)
    }
}

fn is_mutating_method(method: &str) -> bool {
    matches!(method, "POST" | "PUT" | "PATCH" | "DELETE")
}

struct ParsedHttpRequest {
    method: String,
    path: String,
    query: BTreeMap<String, String>,
    headers: BTreeMap<String, String>,
    body: Vec<u8>,
}

async fn read_http_request(stream: &mut TcpStream) -> Option<ParsedHttpRequest> {
    let mut raw = Vec::with_capacity(4096);
    let mut chunk = [0u8; 4096];
    let header_end = loop {
        if let Some(pos) = find_header_end(&raw) {
            break pos;
        }
        let n = stream.read(&mut chunk).await.ok()?;
        if n == 0 {
            return None;
        }
        raw.extend_from_slice(&chunk[..n]);
    };

    let header_bytes = &raw[..header_end];
    let header_str = String::from_utf8_lossy(header_bytes);
    let mut lines = header_str.split("\r\n");
    let req_line = lines.next()?;
    let mut parts = req_line.split_whitespace();
    let method = parts.next()?.to_ascii_uppercase();
    let target = parts.next()?;

    let (path, query) = split_path_and_query(target);

    let mut headers = BTreeMap::new();
    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_string());
        }
    }

    let mut body_buf = raw[header_end + 4..].to_vec();
    let is_chunked = headers
        .get("transfer-encoding")
        .is_some_and(|v| v.to_ascii_lowercase().contains("chunked"));

    let body = if is_chunked {
        read_chunked_body(stream, body_buf).await?
    } else if let Some(len_str) = headers.get("content-length") {
        let content_len: usize = len_str.trim().parse().ok()?;
        while body_buf.len() < content_len {
            let n = stream.read(&mut chunk).await.ok()?;
            if n == 0 {
                break;
            }
            body_buf.extend_from_slice(&chunk[..n]);
        }
        body_buf.truncate(content_len);
        body_buf
    } else {
        Vec::new()
    };

    Some(ParsedHttpRequest {
        method,
        path,
        query,
        headers,
        body,
    })
}

async fn read_chunked_body(stream: &mut TcpStream, mut buf: Vec<u8>) -> Option<Vec<u8>> {
    let mut out = Vec::new();
    let mut tmp = [0u8; 4096];
    loop {
        let line_end = loop {
            if let Some(pos) = find_crlf(&buf) {
                break pos;
            }
            let n = stream.read(&mut tmp).await.ok()?;
            if n == 0 {
                return Some(out);
            }
            buf.extend_from_slice(&tmp[..n]);
        };
        let size_line = String::from_utf8_lossy(&buf[..line_end]).to_string();
        let size_hex = size_line.split(';').next().unwrap_or("").trim();
        let chunk_size = usize::from_str_radix(size_hex, 16).ok()?;
        buf.drain(..line_end + 2);
        if chunk_size == 0 {
            return Some(out);
        }
        while buf.len() < chunk_size + 2 {
            let n = stream.read(&mut tmp).await.ok()?;
            if n == 0 {
                return None;
            }
            buf.extend_from_slice(&tmp[..n]);
        }
        out.extend_from_slice(&buf[..chunk_size]);
        buf.drain(..chunk_size + 2);
    }
}

fn find_header_end(buf: &[u8]) -> Option<usize> {
    buf.windows(4).position(|w| w == b"\r\n\r\n")
}

fn find_crlf(buf: &[u8]) -> Option<usize> {
    buf.windows(2).position(|w| w == b"\r\n")
}

fn split_path_and_query(target: &str) -> (String, BTreeMap<String, String>) {
    let (raw_path, raw_query) = match target.split_once('?') {
        Some((p, q)) => (p, Some(q)),
        None => (target, None),
    };
    let mut query = BTreeMap::new();
    if let Some(q) = raw_query {
        for (k, v) in url::form_urlencoded::parse(q.as_bytes()) {
            query.insert(k.into_owned(), v.into_owned());
        }
    }
    (raw_path.to_string(), query)
}

fn parse_tus_metadata(raw: &str) -> BTreeMap<String, String> {
    let mut out = BTreeMap::new();
    for pair in raw.split(',') {
        let trimmed = pair.trim();
        if trimmed.is_empty() {
            continue;
        }
        match trimmed.split_once(' ') {
            Some((k, b64)) => {
                let bytes = BASE64_STD.decode(b64.trim()).expect("valid base64");
                let val = String::from_utf8(bytes).expect("valid UTF-8 tus metadata");
                out.insert(k.trim().to_string(), val);
            }
            None => {
                out.insert(trimmed.to_string(), String::new());
            }
        }
    }
    out
}

fn json_subset_matches(expected: &Value, actual: &Value) -> bool {
    match (expected, actual) {
        (Value::Object(exp_map), Value::Object(act_map)) => exp_map.iter().all(|(k, exp_v)| {
            act_map
                .get(k)
                .is_some_and(|act_v| json_subset_matches(exp_v, act_v))
        }),
        (Value::Array(exp_arr), Value::Array(act_arr)) => {
            exp_arr.len() == act_arr.len()
                && exp_arr
                    .iter()
                    .zip(act_arr.iter())
                    .all(|(e, a)| json_subset_matches(e, a))
        }
        _ => expected == actual,
    }
}

fn stub_matches(stub: &ServerStub, req: &ParsedHttpRequest) -> bool {
    if !stub.when.method.eq_ignore_ascii_case(&req.method) {
        return false;
    }
    if stub.when.path != req.path {
        return false;
    }

    // Query subset matching + strict create_only collision guard on simple upload.
    for (k, v) in &stub.when.query {
        if req.query.get(k).map(String::as_str) != Some(v.as_str()) {
            return false;
        }
    }
    if req.method == "POST"
        && req.path == "/api/v1/drive/items/upload"
        && !stub.when.query.contains_key("collision")
    {
        if let Some(actual_collision) = req.query.get("collision") {
            if actual_collision != "create_only" {
                return false;
            }
        }
    }

    // Header subset matching (case-insensitive header name).
    for (k, v) in &stub.when.headers {
        if req.headers.get(&k.to_ascii_lowercase()).map(String::as_str) != Some(v.as_str()) {
            return false;
        }
    }

    if let Some(expected_len) = stub.when.upload_length {
        let actual_len = req
            .headers
            .get("upload-length")
            .and_then(|s| s.parse::<u64>().ok());
        if actual_len != Some(expected_len) {
            return false;
        }
    }

    if let Some(expected_off) = stub.when.upload_offset {
        let actual_off = req
            .headers
            .get("upload-offset")
            .and_then(|s| s.parse::<u64>().ok());
        if actual_off != Some(expected_off) {
            return false;
        }
    }

    if !stub.when.tus_metadata.is_empty() || (req.method == "POST" && req.path == "/api/v1/uploads")
    {
        let parsed_meta = req
            .headers
            .get("upload-metadata")
            .map(|raw| parse_tus_metadata(raw))
            .unwrap_or_default();
        for (k, v) in &stub.when.tus_metadata {
            if parsed_meta.get(k).map(String::as_str) != Some(v.as_str()) {
                return false;
            }
        }
        if req.method == "POST"
            && req.path == "/api/v1/uploads"
            && !stub.when.tus_metadata.contains_key("collision")
        {
            if let Some(actual_collision) = parsed_meta.get("collision") {
                if actual_collision != "create_only" {
                    return false;
                }
            }
        }
    }

    if let Some(expected_body) = &stub.when.body_json {
        let Ok(actual_body) = serde_json::from_slice::<Value>(&req.body) else {
            return false;
        };
        if !json_subset_matches(expected_body, &actual_body) {
            return false;
        }
    }

    true
}

enum DispatchAction {
    HttpResponse {
        status: u16,
        headers: Vec<(String, String)>,
        body: Vec<u8>,
        post_sse: Vec<SseOutMsg>,
    },
    NetworkReset,
    SseStream,
}

async fn handle_connection(mut stream: TcpStream, state: Arc<Mutex<LoopbackServerState>>) {
    let Some(req) = read_http_request(&mut stream).await else {
        return;
    };

    let (action, sse_tx_opt) = {
        let mut st = state.lock().unwrap();
        let action = dispatch_request(&mut st, &req);
        let tx = if matches!(action, DispatchAction::SseStream) {
            Some(st.sse_tx.clone())
        } else {
            None
        };
        (action, tx)
    };

    match action {
        DispatchAction::NetworkReset => {
            // Drop without sending any HTTP response bytes to trigger a real transport error.
            let _ = stream.shutdown().await;
            drop(stream);
        }
        DispatchAction::SseStream => {
            let mut rx = sse_tx_opt.expect("sse_tx").subscribe();
            let head = concat!(
                "HTTP/1.1 200 OK\r\n",
                "Content-Type: text/event-stream\r\n",
                "Cache-Control: no-cache\r\n",
                "X-Outpost-Latest-Seq: 0\r\n",
                "Connection: close\r\n",
                "\r\n",
                ": connected\n\n"
            );
            if stream.write_all(head.as_bytes()).await.is_err() {
                return;
            }
            let _ = stream.flush().await;
            loop {
                match rx.recv().await {
                    Ok(SseOutMsg::JobUpdated(payload)) => {
                        let frame = format!("event: job.updated\ndata: {payload}\n\n");
                        if stream.write_all(frame.as_bytes()).await.is_err() {
                            break;
                        }
                        if stream.flush().await.is_err() {
                            break;
                        }
                    }
                    Ok(SseOutMsg::CloseStream) => break,
                    Err(broadcast::error::RecvError::Lagged(_)) => continue,
                    Err(broadcast::error::RecvError::Closed) => break,
                }
            }
            let _ = stream.shutdown().await;
        }
        DispatchAction::HttpResponse {
            status,
            headers,
            body,
            post_sse,
        } => {
            let reason = http_reason_phrase(status);
            let mut head = format!(
                "HTTP/1.1 {status} {reason}\r\nContent-Length: {}\r\nConnection: close\r\n",
                body.len()
            );
            for (k, v) in headers {
                head.push_str(&format!("{k}: {v}\r\n"));
            }
            head.push_str("\r\n");
            let _ = stream.write_all(head.as_bytes()).await;
            if !body.is_empty() {
                let _ = stream.write_all(&body).await;
            }
            let _ = stream.flush().await;
            let _ = stream.shutdown().await;

            if !post_sse.is_empty() {
                let tx = state.lock().unwrap().sse_tx.clone();
                for msg in post_sse {
                    let _ = tx.send(msg);
                }
            }
        }
    }
}

fn dispatch_request(st: &mut LoopbackServerState, req: &ParsedHttpRequest) -> DispatchAction {
    // 1. SSE event stream for Rust's async S3 job waiter.
    if req.method == "GET" && req.path == "/api/v1/events" {
        record_request(st, None, req);
        return DispatchAction::SseStream;
    }

    // 2. Evaluate explicit stubs in array order (respecting `after_stub`, `times`, `repeat`).
    let mut matched_idx: Option<usize> = None;
    for (idx, stub) in st.stubs.iter().enumerate() {
        if let Some(after_id) = &stub.after_stub {
            let after_hits = st.stub_match_counts.get(after_id).copied().unwrap_or(0);
            if after_hits == 0 {
                continue;
            }
        }
        let hits = st.stub_match_counts.get(&stub.id).copied().unwrap_or(0);
        if !stub.repeat {
            let max_hits = stub.times.unwrap_or(1);
            if hits >= max_hits {
                continue;
            }
        }
        if stub_matches(stub, req) {
            matched_idx = Some(idx);
            break;
        }
    }

    if let Some(idx) = matched_idx {
        let stub = st.stubs[idx].clone();
        *st.stub_match_counts.entry(stub.id.clone()).or_insert(0) += 1;
        record_request(st, Some(stub.id.clone()), req);

        if stub.network_error.is_some() {
            return DispatchAction::NetworkReset;
        }

        let resp = stub
            .respond
            .as_ref()
            .expect("non-network_error stub must have respond");

        // Track uploaded bytes for simple upload & tus PATCH commits.
        track_uploaded_bytes(st, req, resp);

        // Update observational_items cache when a 2xx stub returns a Drive item JSON object.
        if (200..300).contains(&resp.status) {
            if let Some(body_json) = &resp.body_json {
                update_observational_items_from_response(st, body_json);
            }
        }

        let (body, default_ct) = encode_stub_response_body(resp);
        let mut headers: Vec<(String, String)> = resp
            .headers
            .iter()
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect();
        if let Some(ct) = default_ct {
            if !headers
                .iter()
                .any(|(k, _)| k.eq_ignore_ascii_case("content-type"))
            {
                headers.push(("Content-Type".to_string(), ct.to_string()));
            }
        }
        // Earlier vectors (09, 10) omit X-Outpost-Latest-Seq on GET /api/v1/drive/items stubs.
        if req.method == "GET"
            && req.path == "/api/v1/drive/items"
            && resp.status == 200
            && !headers
                .iter()
                .any(|(k, _)| k.eq_ignore_ascii_case("x-outpost-latest-seq"))
        {
            headers.push(("X-Outpost-Latest-Seq".to_string(), "0".to_string()));
        }

        return DispatchAction::HttpResponse {
            status: resp.status,
            headers,
            body,
            post_sse: Vec::new(),
        };
    }

    // 3. `GET /api/v1/jobs/{id}` translated from vector `job_transitions`.
    if req.method == "GET" {
        if let Some(job_id) = req.path.strip_prefix("/api/v1/jobs/") {
            if !job_id.is_empty() && !job_id.contains('/') {
                record_request(st, None, req);
                return dispatch_job_lookup(st, job_id);
            }
        }
    }

    // 4. Built-in observational defaults for valid auxiliary read-only requests.
    record_request(st, None, req);

    if req.method == "GET" && req.path == "/api/v1/drive/jobs" {
        let body = serde_json::to_vec(&json!({ "jobs": st.observational_drive_jobs })).unwrap();
        return DispatchAction::HttpResponse {
            status: 200,
            headers: vec![("Content-Type".to_string(), "application/json".to_string())],
            body,
            post_sse: Vec::new(),
        };
    }

    if req.method == "GET" && req.path == "/api/v1/drive/items" {
        let is_recursive = req
            .query
            .get("recursive")
            .is_some_and(|v| v.eq_ignore_ascii_case("true"));
        let parent_filter = req.query.get("parent_id").map(String::as_str);
        let items: Vec<Value> = st
            .observational_items
            .values()
            .filter(|item| {
                if is_recursive {
                    return true;
                }
                match parent_filter {
                    Some(pid) => item.get("parent_id").and_then(Value::as_str) == Some(pid),
                    None => item
                        .get("parent_id")
                        .and_then(Value::as_str)
                        .is_none_or(str::is_empty),
                }
            })
            .cloned()
            .collect();
        let body = serde_json::to_vec(&json!({
            "items": items,
            "breadcrumbs": [],
            "next_cursor": "",
            "has_more": false,
        }))
        .unwrap();
        return DispatchAction::HttpResponse {
            status: 200,
            headers: vec![
                ("Content-Type".to_string(), "application/json".to_string()),
                ("X-Outpost-Latest-Seq".to_string(), "0".to_string()),
            ],
            body,
            post_sse: Vec::new(),
        };
    }

    if req.method == "GET" {
        if let Some(rest) = req.path.strip_prefix("/api/v1/drive/items/") {
            if let Some(item_id) = rest.strip_suffix("/download") {
                if !item_id.is_empty() && !item_id.contains('/') {
                    let bytes = st
                        .remote_item_bytes
                        .get(item_id)
                        .cloned()
                        .unwrap_or_else(|| {
                            format!("observational-remote-bytes:{item_id}").into_bytes()
                        });
                    let mut headers = vec![(
                        "Content-Type".to_string(),
                        "application/octet-stream".to_string(),
                    )];
                    if let Some(etag) = st
                        .observational_items
                        .get(item_id)
                        .and_then(|v| v.get("write_etag"))
                        .and_then(Value::as_str)
                    {
                        headers.push(("ETag".to_string(), etag.to_string()));
                        headers.push(("X-Outpost-Write-ETag".to_string(), etag.to_string()));
                    }
                    return DispatchAction::HttpResponse {
                        status: 200,
                        headers,
                        body: bytes,
                        post_sse: Vec::new(),
                    };
                }
            } else if !rest.is_empty() && !rest.contains('/') {
                if let Some(item) = st.observational_items.get(rest) {
                    let body = serde_json::to_vec(item).unwrap();
                    return DispatchAction::HttpResponse {
                        status: 200,
                        headers: vec![("Content-Type".to_string(), "application/json".to_string())],
                        body,
                        post_sse: Vec::new(),
                    };
                }
                let body = serde_json::to_vec(&json!({
                    "type": "urn:outpost:error:not_found",
                    "title": "Not Found",
                    "status": 404,
                    "code": "not_found",
                    "detail": "Drive item not found"
                }))
                .unwrap();
                return DispatchAction::HttpResponse {
                    status: 404,
                    headers: vec![(
                        "Content-Type".to_string(),
                        "application/problem+json".to_string(),
                    )],
                    body,
                    post_sse: Vec::new(),
                };
            }
        }
    }

    // 5. Unmatched requests fail strictly (mutating requests unless disabled;
    //    any non-observational read route always fails so missing stubs never hide).
    if !is_mutating_method(&req.method) || st.strict_unmatched_mutations {
        let body_preview = String::from_utf8_lossy(&req.body);
        st.unmatched_mutations.push(format!(
            "unmatched request: {} {} query={:?} headers={:?} body={:?}",
            req.method, req.path, req.query, req.headers, body_preview
        ));
    }

    let body = serde_json::to_vec(&json!({
        "type": "urn:outpost:error:unmatched_request",
        "title": "Unmatched Contract Stub",
        "status": 500,
        "code": "unmatched_request",
        "detail": format!("No contract stub matched {} {}", req.method, req.path),
    }))
    .unwrap();
    DispatchAction::HttpResponse {
        status: 500,
        headers: vec![(
            "Content-Type".to_string(),
            "application/problem+json".to_string(),
        )],
        body,
        post_sse: Vec::new(),
    }
}

fn dispatch_job_lookup(st: &mut LoopbackServerState, job_id: &str) -> DispatchAction {
    let Some(job) = st.jobs.get_mut(job_id) else {
        let body = serde_json::to_vec(&json!({
            "type": "urn:outpost:error:not_found",
            "title": "Not Found",
            "status": 404,
            "code": "not_found",
            "detail": "Job not found"
        }))
        .unwrap();
        return DispatchAction::HttpResponse {
            status: 404,
            headers: vec![(
                "Content-Type".to_string(),
                "application/problem+json".to_string(),
            )],
            body,
            post_sse: Vec::new(),
        };
    };

    job.lookups += 1;
    let total_steps = job.spec.steps.len();
    let idx = job.step_idx.min(total_steps.saturating_sub(1));
    let step = job.spec.steps[idx].clone();

    if let Some(http_status) = step.http_status {
        if !step.repeat && idx + 1 < total_steps {
            job.step_idx = idx + 1;
        }
        let code = step.error_code.as_deref().unwrap_or("job_error");
        let body = serde_json::to_vec(&json!({
            "type": format!("urn:outpost:error:{code}"),
            "title": http_reason_phrase(http_status),
            "status": http_status,
            "code": code,
            "detail": format!("Job {job_id} returned HTTP {http_status} ({code})")
        }))
        .unwrap();
        return DispatchAction::HttpResponse {
            status: http_status,
            headers: vec![(
                "Content-Type".to_string(),
                "application/problem+json".to_string(),
            )],
            body,
            post_sse: Vec::new(),
        };
    }

    let status_str = step
        .status
        .clone()
        .unwrap_or_else(|| "succeeded".to_string());
    let mut resp_obj = json!({
        "id": job.spec.job_id,
        "kind": job.spec.kind,
        "status": status_str,
        "attempts": step.attempts.unwrap_or(1),
        "max_attempts": step.max_attempts.unwrap_or(3),
    });
    if let Some(prog) = &step.progress {
        resp_obj["progress"] = prog.clone();
    }
    if let Some(err) = &step.last_error {
        resp_obj["last_error"] = Value::String(err.clone());
    }

    let mut post_sse = Vec::new();
    let is_terminal = matches!(status_str.as_str(), "succeeded" | "failed" | "cancelled");
    if !is_terminal && !step.repeat && idx + 1 < total_steps {
        let mut next_idx = idx + 1;
        while next_idx < total_steps {
            let next_step = &job.spec.steps[next_idx];
            job.step_idx = next_idx;
            if next_step.http_status.is_some() {
                post_sse.push(SseOutMsg::CloseStream);
                break;
            }
            let next_status = next_step
                .status
                .clone()
                .unwrap_or_else(|| "succeeded".to_string());
            let mut ev = json!({
                "job_id": job.spec.job_id,
                "kind": job.spec.kind,
                "status": next_status,
            });
            if let Some(prog) = &next_step.progress {
                ev["progress"] = prog.clone();
            }
            if let Some(err) = &next_step.last_error {
                ev["last_error"] = Value::String(err.clone());
            }
            post_sse.push(SseOutMsg::JobUpdated(ev.to_string()));
            if matches!(next_status.as_str(), "succeeded" | "failed" | "cancelled")
                || next_step.repeat
            {
                break;
            }
            next_idx += 1;
        }
    }

    let body = serde_json::to_vec(&resp_obj).unwrap();
    DispatchAction::HttpResponse {
        status: 200,
        headers: vec![("Content-Type".to_string(), "application/json".to_string())],
        body,
        post_sse,
    }
}

fn record_request(st: &mut LoopbackServerState, stub_id: Option<String>, req: &ParsedHttpRequest) {
    let order_idx = st.recorded_requests.len();
    st.recorded_requests.push(RecordedRequest {
        order_idx,
        stub_id,
        method: req.method.clone(),
        path: req.path.clone(),
        query: req.query.clone(),
        headers: req.headers.clone(),
        body: req.body.clone(),
    });
}

fn track_uploaded_bytes(
    st: &mut LoopbackServerState,
    req: &ParsedHttpRequest,
    resp: &StubResponse,
) {
    if req.method == "POST"
        && req.path == "/api/v1/drive/items/upload"
        && (200..300).contains(&resp.status)
    {
        if let Some(id) = resp
            .body_json
            .as_ref()
            .and_then(|v| v.get("id"))
            .and_then(Value::as_str)
        {
            st.committed_upload_server_ids.insert(id.to_string());
            st.uploaded_bytes_by_server_id
                .insert(id.to_string(), req.body.clone());
        }
    } else if req.method == "PATCH" {
        if let Some(upload_id) = req.path.strip_prefix("/api/v1/uploads/") {
            let offset = req
                .headers
                .get("upload-offset")
                .and_then(|s| s.parse::<usize>().ok())
                .unwrap_or(0);
            if (200..300).contains(&resp.status) {
                let buf = st.tus_buffers.entry(upload_id.to_string()).or_default();
                if buf.len() < offset + req.body.len() {
                    buf.resize(offset + req.body.len(), 0);
                }
                buf[offset..offset + req.body.len()].copy_from_slice(&req.body);
                if let Some((_, item_id)) = resp
                    .headers
                    .iter()
                    .find(|(k, _)| k.eq_ignore_ascii_case("x-outpost-item-id"))
                {
                    let finished = buf.clone();
                    st.committed_upload_server_ids.insert(item_id.clone());
                    st.uploaded_bytes_by_server_id
                        .insert(item_id.clone(), finished);
                }
            } else if resp.status == 409 {
                let is_offset_mismatch = resp
                    .body_json
                    .as_ref()
                    .and_then(|v| v.get("code"))
                    .and_then(Value::as_str)
                    == Some("upload_offset_mismatch");
                if is_offset_mismatch {
                    let server_offset = resp
                        .headers
                        .iter()
                        .find(|(k, _)| k.eq_ignore_ascii_case("upload-offset"))
                        .and_then(|(_, v)| v.parse::<usize>().ok())
                        .or_else(|| {
                            resp.body_json
                                .as_ref()
                                .and_then(|v| v.get("upload_offset"))
                                .and_then(Value::as_u64)
                                .map(|n| n as usize)
                        });
                    if let Some(srv_off) = server_offset {
                        if offset <= srv_off && offset + req.body.len() >= srv_off {
                            let prefix_len = srv_off - offset;
                            let buf = st.tus_buffers.entry(upload_id.to_string()).or_default();
                            if buf.len() < srv_off {
                                buf.resize(srv_off, 0);
                            }
                            buf[offset..srv_off].copy_from_slice(&req.body[..prefix_len]);
                        }
                    }
                }
            }
        }
    }
}

fn update_observational_items_from_response(st: &mut LoopbackServerState, body_json: &Value) {
    if let Some(id) = body_json.get("id").and_then(Value::as_str) {
        if body_json.get("kind").and_then(Value::as_str).is_some() {
            st.observational_items
                .insert(id.to_string(), body_json.clone());
        }
    }
    if let Some(arr) = body_json.get("items").and_then(Value::as_array) {
        for item in arr {
            if let Some(id) = item.get("id").and_then(Value::as_str) {
                if item.get("kind").and_then(Value::as_str).is_some() {
                    st.observational_items.insert(id.to_string(), item.clone());
                }
            }
        }
    }
}

fn encode_stub_response_body(resp: &StubResponse) -> (Vec<u8>, Option<&'static str>) {
    if let Some(v) = &resp.body_json {
        (serde_json::to_vec(v).unwrap(), Some("application/json"))
    } else if let Some(raw) = &resp.body_raw {
        (raw.as_bytes().to_vec(), None)
    } else if let Some(b64) = &resp.body_base64 {
        (
            BASE64_STD.decode(b64).expect("decode stub body_base64"),
            None,
        )
    } else {
        (Vec::new(), None)
    }
}

fn http_reason_phrase(status: u16) -> &'static str {
    match status {
        200 => "OK",
        201 => "Created",
        202 => "Accepted",
        204 => "No Content",
        400 => "Bad Request",
        401 => "Unauthorized",
        403 => "Forbidden",
        404 => "Not Found",
        405 => "Method Not Allowed",
        408 => "Request Timeout",
        409 => "Conflict",
        410 => "Gone",
        412 => "Precondition Failed",
        426 => "Upgrade Required",
        429 => "Too Many Requests",
        500 => "Internal Server Error",
        501 => "Not Implemented",
        502 => "Bad Gateway",
        503 => "Service Unavailable",
        _ => "Status",
    }
}

// ---------------------------------------------------------------------------
// Harness state & vector runner
// ---------------------------------------------------------------------------

struct VectorRunner {
    vector_id: String,
    bindings: BTreeMap<String, String>,
    server: LoopbackServer,
    _temp_dir: tempfile::TempDir,
    storage: Arc<AccountStorage>,
    content_store: Arc<dyn ContentStore>,
    local_content: LocalContentStore,
    clock: Arc<dyn Clock>,
    replay_config: ReplayConfig,
    instance_url: InstanceUrl,
    current_device_name: String,
    engine: OfflineWriteEngine,

    // Bidirectional logical `tmp_*` <-> Rust `local_*` temp ID maps.
    logical_to_rust: BTreeMap<String, String>,
    rust_to_logical: BTreeMap<String, String>,

    // Per-change tracking across multi-phase actions.
    initial_ops: BTreeMap<String, String>,
    initial_idempotency_keys: BTreeMap<String, String>,
    completed_change_ids: BTreeSet<String>,
    discarded_change_ids: BTreeSet<String>,
    resolved_conflicts: BTreeSet<(String, String)>,
    confirmed_holds: BTreeSet<String>,
    cancelled_holds: BTreeSet<String>,
    conflict_copies_by_origin: BTreeMap<String, Vec<String>>,
    last_drain_stopped_transient: bool,
}

impl VectorRunner {
    async fn setup(vector: &ContractVector) -> Self {
        let server = LoopbackServer::start(vector).await;
        let temp_dir = tempfile::tempdir().expect("create tempdir");
        let instance_url = InstanceUrl::parse(&server.base_url).expect("parse loopback URL");
        let account_key = AccountKey::new(instance_url.clone(), "usr_contract_test").unwrap();
        let roots = StorageRoots::from_xdg_dirs(
            temp_dir.path().join("cache"),
            temp_dir.path().join("data"),
        );
        let storage = Arc::new(AccountStorage::open(&roots, &account_key).expect("open storage"));
        let local_content = LocalContentStore::new(storage.paths().clone());
        let content_store: Arc<dyn ContentStore> =
            Arc::new(LocalContentStore::new(storage.paths().clone()));

        let now_str = vector
            .metadata
            .now
            .as_deref()
            .unwrap_or(DEFAULT_NOW_RFC3339);
        let now_secs = parse_rfc3339_unix_secs(now_str)
            .unwrap_or_else(|| panic!("invalid metadata.now {now_str:?}"));
        let clock: Arc<dyn Clock> = Arc::new(FixedClock(now_secs));

        let device_name = vector
            .metadata
            .device_name
            .clone()
            .unwrap_or_else(|| "Outpost Drive".to_string());

        let replay_config = ReplayConfig {
            simple_upload_max_bytes: vector
                .metadata
                .upload_limits
                .as_ref()
                .and_then(|l| l.simple_upload_max_bytes)
                .unwrap_or(DEFAULT_SIMPLE_UPLOAD_MAX_BYTES),
            tus_chunk_bytes: vector
                .metadata
                .upload_limits
                .as_ref()
                .and_then(|l| l.tus_chunk_size_bytes)
                .unwrap_or(DEFAULT_TUS_CHUNK_BYTES),
            show_hidden: true,
            job_wait_timeout: Duration::from_secs(10),
            max_storage_busy_retries: 8,
            storage_busy_retry_delay: Duration::ZERO,
            max_tus_chunks_per_step: None,
        };

        let engine = build_engine(
            &instance_url,
            &device_name,
            Arc::clone(&storage),
            Arc::clone(&content_store),
            replay_config,
            Arc::clone(&clock),
        );

        let mut logical_to_rust = BTreeMap::new();
        let mut rust_to_logical = BTreeMap::new();
        let mut register_temp_id = |raw: &str| {
            if raw.starts_with("tmp_") && !logical_to_rust.contains_key(raw) {
                let rust_id = format!("{LOCAL_TEMP_ID_PREFIX}{raw}");
                logical_to_rust.insert(raw.to_string(), rust_id.clone());
                rust_to_logical.insert(rust_id, raw.to_string());
            }
        };
        for key in vector.scripted_server.bindings.keys() {
            register_temp_id(key);
        }
        for chg in &vector.initial_state.pending_changes {
            register_temp_id(&chg.item_id);
            if let Some(p) = &chg.parent_id {
                register_temp_id(p);
            }
            if let Some(dp) = &chg.destination_parent_id {
                register_temp_id(dp);
            }
        }

        // Seed `initial_state.remote_items` (marking files Available Offline so KeepServer/KeepBoth
        // restore authoritative server bytes cleanly into LocalContentStore).
        let mut virtual_parent: BTreeMap<String, Option<String>> = BTreeMap::new();
        let mut virtual_name: BTreeMap<String, String> = BTreeMap::new();
        let mut item_is_folder: BTreeMap<String, bool> = BTreeMap::new();

        for item in &vector.initial_state.remote_items {
            let remote = RemoteDriveItem {
                id: item.id.clone(),
                parent_id: item.parent_id.clone().unwrap_or_default(),
                name: item.name.clone(),
                kind: item.kind.clone(),
                size_bytes: item.size_bytes.unwrap_or(0),
                modified_at: item.modified_at.clone(),
                path: item.path.clone(),
                mime_type: item.mime_type.clone(),
                write_etag: item.write_etag.clone(),
                content_sha256: item.content_sha256.clone(),
                last_modified_device_name: item.last_modified_device_name.clone(),
                last_modified_source: item.last_modified_source.clone(),
                starred: item.starred,
                hidden: item.hidden,
            };
            outpost_drive_core::storage::test_support::upsert_remote_item(&storage, &remote, None)
                .expect("seed remote_item");
            virtual_parent.insert(item.id.clone(), item.parent_id.clone());
            virtual_name.insert(item.id.clone(), item.name.clone());
            item_is_folder.insert(item.id.clone(), item.kind == "folder");

            if item.kind == "file" {
                outpost_drive_core::storage::test_support::set_available_offline_mark(
                    &storage,
                    &AvailableOfflineMark {
                        item_id: item.id.clone(),
                        marked_at: now_secs,
                        recursive: false,
                        synced_write_etag: item.write_etag.clone(),
                        synced_content_sha256: item.content_sha256.clone(),
                    },
                )
                .expect("seed available_offline_mark");

                let initial_bytes = if let Some(utf8) = &item.content_utf8 {
                    Some(utf8.as_bytes().to_vec())
                } else {
                    item.content_base64.as_ref().map(|b64| {
                        BASE64_STD
                            .decode(b64)
                            .expect("decode remote content_base64")
                    })
                };
                if let Some(bytes) = initial_bytes {
                    local_content
                        .write_offline_bytes(&item.id, &bytes)
                        .expect("seed offline bytes");
                    let sha = item
                        .content_sha256
                        .clone()
                        .unwrap_or_else(|| sha256_hex(&bytes));
                    outpost_drive_core::storage::test_support::upsert_offline_file(
                        &storage,
                        &OfflineFileRecord {
                            item_id: item.id.clone(),
                            size_bytes: bytes.len() as u64,
                            write_etag: item.write_etag.clone(),
                            content_sha256: Some(sha),
                            modified_at: item.modified_at.clone(),
                            synced_at: now_secs,
                        },
                    )
                    .expect("seed offline_file");
                }
            }
        }

        // Decode `initial_state.staged_files`.
        let mut staged_files: BTreeMap<String, (Vec<u8>, String)> = BTreeMap::new();
        for sf in &vector.initial_state.staged_files {
            let bytes = sf.decoded_bytes();
            let computed_sha = sha256_hex(&bytes);
            if let Some(declared_sha) = &sf.content_sha256 {
                assert!(
                    declared_sha.eq_ignore_ascii_case(&computed_sha),
                    "vector {} staged file {} content_sha256 mismatch",
                    vector.metadata.id,
                    sf.ref_name
                );
            }
            staged_files.insert(sf.ref_name.clone(), (bytes, computed_sha));
        }

        // Seed `initial_state.pending_changes` in exact array order.
        let mut initial_ops = BTreeMap::new();
        let mut initial_idempotency_keys = BTreeMap::new();
        let mut created_offline_items: BTreeSet<String> = BTreeSet::new();

        fs::create_dir_all(&storage.paths().staged_dir).expect("ensure staged dir");

        for (idx, chg) in vector.initial_state.pending_changes.iter().enumerate() {
            let rust_op = match chg.op.as_str() {
                "create_folder" => OP_CREATE_FOLDER,
                "create_file" => OP_CREATE_FILE,
                "edit_file" => OP_EDIT,
                "rename" => OP_RENAME,
                "move" => OP_MOVE,
                "trash" => OP_TRASH,
                other => panic!("unsupported pending_change op {other:?}"),
            };
            let rust_item_id = logical_to_rust
                .get(&chg.item_id)
                .cloned()
                .unwrap_or_else(|| chg.item_id.clone());
            let rust_parent_id = chg
                .parent_id
                .as_ref()
                .map(|p| logical_to_rust.get(p).cloned().unwrap_or_else(|| p.clone()));
            let rust_dest_parent_id = chg
                .destination_parent_id
                .as_ref()
                .map(|p| logical_to_rust.get(p).cloned().unwrap_or_else(|| p.clone()));

            if rust_op == OP_CREATE_FOLDER {
                item_is_folder.insert(rust_item_id.clone(), true);
                created_offline_items.insert(rust_item_id.clone());
            } else if rust_op == OP_CREATE_FILE {
                item_is_folder.insert(rust_item_id.clone(), false);
                created_offline_items.insert(rust_item_id.clone());
            }

            let is_folder = item_is_folder.get(&rust_item_id).copied().unwrap_or(false);
            let name = chg
                .name
                .clone()
                .or_else(|| virtual_name.get(&rust_item_id).cloned());

            let effective_parent = match rust_op {
                OP_MOVE => rust_dest_parent_id.clone(),
                _ => rust_parent_id
                    .clone()
                    .or_else(|| virtual_parent.get(&rust_item_id).cloned().flatten()),
            };

            let local_path = name.as_deref().map(|n| {
                compute_virtual_path(
                    effective_parent.as_deref(),
                    n,
                    &virtual_parent,
                    &virtual_name,
                )
            });

            // Advance virtual tree for subsequent ops in the array.
            match rust_op {
                OP_CREATE_FOLDER | OP_CREATE_FILE => {
                    virtual_parent.insert(rust_item_id.clone(), rust_parent_id.clone());
                    if let Some(n) = &name {
                        virtual_name.insert(rust_item_id.clone(), n.clone());
                    }
                }
                OP_RENAME => {
                    if let Some(n) = &name {
                        virtual_name.insert(rust_item_id.clone(), n.clone());
                    }
                }
                OP_MOVE => {
                    virtual_parent.insert(rust_item_id.clone(), rust_dest_parent_id.clone());
                }
                _ => {}
            }

            let (payload_path, local_sha256, local_size_bytes) =
                if let Some(sf_ref) = &chg.staged_file_ref {
                    let (bytes, sha) = staged_files.get(sf_ref).unwrap_or_else(|| {
                        panic!(
                            "vector {} pending change {} references unknown staged_file_ref {}",
                            vector.metadata.id, chg.id, sf_ref
                        )
                    });
                    let filename = format!("{}.bin", chg.id);
                    let target = storage.paths().staged_dir.join(&filename);
                    let mut opts = OpenOptions::new();
                    opts.create(true).truncate(true).write(true);
                    let mut file = opts.open(&target).expect("open staged payload file");
                    file.write_all(bytes).expect("write staged payload");
                    file.sync_all().expect("sync staged payload");
                    (
                        Some(format!("staged/{filename}")),
                        Some(sha.clone()),
                        Some(bytes.len() as u64),
                    )
                } else {
                    (None, None, None)
                };

            let remote_item = storage.get_remote_item(&rust_item_id).unwrap();
            let expected_write_etag = if is_folder
                || matches!(rust_op, OP_CREATE_FOLDER | OP_CREATE_FILE)
                || created_offline_items.contains(&rust_item_id)
            {
                chg.base_write_etag.clone()
            } else {
                chg.base_write_etag
                    .clone()
                    .or_else(|| remote_item.as_ref().and_then(|r| r.write_etag.clone()))
            };
            let base_content_sha256 = if is_folder
                || matches!(rust_op, OP_CREATE_FOLDER | OP_CREATE_FILE)
                || created_offline_items.contains(&rust_item_id)
            {
                chg.base_content_sha256.clone()
            } else {
                chg.base_content_sha256
                    .clone()
                    .or_else(|| remote_item.as_ref().and_then(|r| r.content_sha256.clone()))
            };

            let idem_key = chg
                .idempotency_key
                .clone()
                .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
            initial_ops.insert(chg.id.clone(), rust_op.to_string());
            initial_idempotency_keys.insert(chg.id.clone(), idem_key.clone());

            let state = if chg.existing_job_id.is_some() {
                STATE_WAITING_JOB
            } else {
                STATE_QUEUED
            };

            let record = PendingChangeRecord {
                id: chg.id.clone(),
                item_id: Some(rust_item_id),
                parent_id: rust_parent_id,
                destination_parent_id: rust_dest_parent_id,
                op: rust_op.to_string(),
                payload_path,
                expected_write_etag,
                idempotency_key: Some(idem_key),
                created_at: now_secs,
                state: state.to_string(),
                last_error: None,
                seq: (idx as i64) + 1,
                name,
                local_path,
                local_sha256,
                local_size_bytes,
                depends_on: Vec::new(),
                tus_upload_id: None,
                tus_offset: 0,
                active_job_id: chg.existing_job_id.clone(),
                trash_impact_confirmed: chg.share_link_confirmed.unwrap_or(false),
                conflict_id: None,
                base_content_sha256,
                path_etag_recovered: false,
            };
            outpost_drive_core::storage::test_support::upsert_pending_change(&storage, &record)
                .expect("seed pending_change");
        }

        Self {
            vector_id: vector.metadata.id.clone(),
            bindings: vector.scripted_server.bindings.clone(),
            server,
            _temp_dir: temp_dir,
            storage,
            content_store,
            local_content,
            clock,
            replay_config,
            instance_url,
            current_device_name: device_name,
            engine,
            logical_to_rust,
            rust_to_logical,
            initial_ops,
            initial_idempotency_keys,
            completed_change_ids: BTreeSet::new(),
            discarded_change_ids: BTreeSet::new(),
            resolved_conflicts: BTreeSet::new(),
            confirmed_holds: BTreeSet::new(),
            cancelled_holds: BTreeSet::new(),
            conflict_copies_by_origin: BTreeMap::new(),
            last_drain_stopped_transient: false,
        }
    }

    fn set_device_name_if_needed(&mut self, device_name: &str) {
        if self.current_device_name != device_name {
            self.current_device_name = device_name.to_string();
            self.engine = build_engine(
                &self.instance_url,
                &self.current_device_name,
                Arc::clone(&self.storage),
                Arc::clone(&self.content_store),
                self.replay_config,
                Arc::clone(&self.clock),
            );
        }
    }

    fn to_rust_item_id(&self, logical_or_server: &str) -> String {
        if let Some(rust_temp) = self.logical_to_rust.get(logical_or_server) {
            if let Ok(Some(mapped_server)) =
                outpost_drive_core::storage::test_support::resolve_temp_id(&self.storage, rust_temp)
            {
                return mapped_server;
            }
            return rust_temp.clone();
        }
        logical_or_server.to_string()
    }

    fn to_logical_item_id(&self, rust_or_server: &str) -> String {
        self.rust_to_logical
            .get(rust_or_server)
            .cloned()
            .unwrap_or_else(|| rust_or_server.to_string())
    }

    fn canonical_conflict_kind(&self, conflict: &ConflictRecord) -> &'static str {
        match conflict.reason.as_str() {
            CONFLICT_REASON_EDIT_VS_REMOTE_DELETE => "edit_vs_remote_delete",
            CONFLICT_REASON_NAME_COLLISION => "name_collision",
            CONFLICT_REASON_VERSION => {
                let op_kind = conflict
                    .pending_change_id
                    .as_deref()
                    .and_then(|id| self.initial_ops.get(id).map(String::as_str));
                match op_kind {
                    Some(OP_MOVE) => "move_conflict",
                    Some(OP_TRASH) => "trash_conflict",
                    _ => "version_conflict",
                }
            }
            other => panic!(
                "[{}] unexpected Rust conflict reason {other:?} on conflict {}",
                self.vector_id, conflict.id
            ),
        }
    }

    fn observable_snapshot(
        &self,
    ) -> (
        Vec<PendingChangeRecord>,
        Vec<ConflictRecord>,
        Vec<RemoteDriveItem>,
    ) {
        let ops = self.storage.list_pending_changes().unwrap();
        let conflicts = self.storage.list_conflicts().unwrap();
        let remotes =
            outpost_drive_core::storage::test_support::list_remote_items(&self.storage).unwrap();
        (ops, conflicts, remotes)
    }

    async fn drain_until_quiescent(&mut self, max_passes: usize) {
        let mut quiescent = false;
        for _pass in 0..max_passes {
            let mut_before = self.server.mutating_request_count();
            let state_before = self.observable_snapshot();

            let report = self
                .engine
                .replay_all(CONTRACT_ACCESS_TOKEN)
                .await
                .unwrap_or_else(|e| {
                    panic!(
                        "[{}] replay_all returned unexpected error: {e}",
                        self.vector_id
                    )
                });

            for step in report.completed.iter().chain(report.self_healed.iter()) {
                match step {
                    ReplayStepOutcome::Completed { op_id, .. }
                    | ReplayStepOutcome::SelfHealed { op_id, .. } => {
                        self.completed_change_ids.insert(op_id.clone());
                    }
                    _ => {}
                }
            }

            self.last_drain_stopped_transient = report.stopped_transient_error.is_some();
            if self.last_drain_stopped_transient {
                // Transient outage stops this drain cleanly without re-attempting until the next drain.
                quiescent = true;
                break;
            }

            let mut_after = self.server.mutating_request_count();
            let state_after = self.observable_snapshot();

            if !report.skipped_busy.is_empty() {
                // Busy items (`409 storage_job_conflict`) retry on the next pass (zero sleep).
                continue;
            }

            if mut_after == mut_before && state_after == state_before {
                quiescent = true;
                break;
            }

            if self.engine.next_runnable_op().unwrap().is_none() {
                quiescent = true;
                break;
            }
        }

        assert!(
            quiescent,
            "[{}] drain_until_quiescent did not reach quiescence within {max_passes} passes",
            self.vector_id
        );
    }

    async fn execute_actions(&mut self, vector: &ContractVector) {
        let default_actions = vec![Action::DrainUntilQuiescent {
            max_passes: None,
            expect: None,
        }];
        let actions = vector.actions.as_deref().unwrap_or(&default_actions);

        for (step_idx, action) in actions.iter().enumerate() {
            match action {
                Action::DrainUntilQuiescent { max_passes, expect } => {
                    self.drain_until_quiescent(max_passes.unwrap_or(DEFAULT_MAX_DRAIN_PASSES))
                        .await;
                    if let Some(exp) = expect {
                        self.assert_expected(
                            exp,
                            &format!("action[{step_idx}] drain_until_quiescent"),
                        );
                    }
                }
                Action::ConfirmShareLinkHold { item_id } => {
                    let target = self.to_rust_item_id(item_id);
                    let hold = self
                        .engine
                        .list_conflicts()
                        .unwrap()
                        .into_iter()
                        .find(|c| {
                            c.reason == CONFLICT_REASON_TRASH_SHARE_LINK_IMPACT
                                && c.item_id == target
                        })
                        .unwrap_or_else(|| {
                            panic!(
                                "[{}] confirm_share_link_hold: no active hold for {item_id} ({target})",
                                self.vector_id
                            )
                        });
                    let outcome = self
                        .engine
                        .resolve_trash_impact(
                            CONTRACT_ACCESS_TOKEN,
                            &hold.id,
                            TrashImpactResolution::TrashAndRevokeShareLinks,
                        )
                        .await
                        .unwrap_or_else(|e| {
                            panic!(
                                "[{}] resolve_trash_impact(confirm) failed: {e}",
                                self.vector_id
                            )
                        });
                    match outcome {
                        ReplayStepOutcome::Completed { op_id, .. }
                        | ReplayStepOutcome::SelfHealed { op_id, .. } => {
                            self.completed_change_ids.insert(op_id);
                        }
                        _ => {}
                    }
                    self.confirmed_holds.insert(item_id.clone());
                }
                Action::CancelShareLinkHold { item_id } => {
                    let target = self.to_rust_item_id(item_id);
                    let hold = self
                        .engine
                        .list_conflicts()
                        .unwrap()
                        .into_iter()
                        .find(|c| {
                            c.reason == CONFLICT_REASON_TRASH_SHARE_LINK_IMPACT
                                && c.item_id == target
                        })
                        .unwrap_or_else(|| {
                            panic!(
                                "[{}] cancel_share_link_hold: no active hold for {item_id} ({target})",
                                self.vector_id
                            )
                        });
                    let outcome = self
                        .engine
                        .resolve_trash_impact(
                            CONTRACT_ACCESS_TOKEN,
                            &hold.id,
                            TrashImpactResolution::KeepFile,
                        )
                        .await
                        .unwrap_or_else(|e| {
                            panic!(
                                "[{}] resolve_trash_impact(cancel) failed: {e}",
                                self.vector_id
                            )
                        });
                    if let ReplayStepOutcome::SelfHealed { op_id, .. } = outcome {
                        self.discarded_change_ids.insert(op_id);
                    }
                    self.cancelled_holds.insert(item_id.clone());
                }
                Action::ResolveConflict {
                    item_id,
                    resolution,
                    device_name,
                } => {
                    if let Some(dn) = device_name {
                        self.set_device_name_if_needed(dn);
                    }
                    let target = self.to_rust_item_id(item_id);
                    let conflict = self
                        .engine
                        .list_conflicts()
                        .unwrap()
                        .into_iter()
                        .find(|c| {
                            c.reason != CONFLICT_REASON_TRASH_SHARE_LINK_IMPACT
                                && c.item_id == target
                        })
                        .unwrap_or_else(|| {
                            panic!(
                                "[{}] resolve_conflict: no active Sync Conflict for {item_id} ({target})",
                                self.vector_id
                            )
                        });
                    let kind = self.canonical_conflict_kind(&conflict).to_string();
                    let strategy = match resolution.as_str() {
                        "keep_mine" => ConflictResolution::KeepMine,
                        "keep_server" => ConflictResolution::KeepServer,
                        "keep_both" => ConflictResolution::KeepBoth,
                        other => {
                            panic!("[{}] unknown conflict resolution {other:?}", self.vector_id)
                        }
                    };

                    let before_ops: BTreeMap<String, PendingChangeRecord> = self
                        .storage
                        .list_pending_changes()
                        .unwrap()
                        .into_iter()
                        .map(|o| (o.id.clone(), o))
                        .collect();
                    let before_mut_count = self.server.mutating_request_count();

                    let outcome = self
                        .engine
                        .resolve_conflict(CONTRACT_ACCESS_TOKEN, &conflict.id, strategy)
                        .await
                        .unwrap_or_else(|e| {
                            panic!(
                                "[{}] resolve_conflict({item_id}, {resolution}) failed: {e}",
                                self.vector_id
                            )
                        });

                    let after_ids: BTreeSet<String> = self
                        .storage
                        .list_pending_changes()
                        .unwrap()
                        .into_iter()
                        .map(|o| o.id)
                        .collect();
                    let removed_ops: Vec<&PendingChangeRecord> = before_ops
                        .iter()
                        .filter(|(id, _)| !after_ids.contains(*id))
                        .map(|(_, op)| op)
                        .collect();
                    let sent_mutation = self.server.mutating_request_count() > before_mut_count;

                    let is_same_item_or_held_op = |op: &PendingChangeRecord| -> bool {
                        conflict.pending_change_id.as_deref() == Some(op.id.as_str())
                            || (op.item_id.as_deref() == Some(conflict.item_id.as_str())
                                && op.op == OP_EDIT)
                    };

                    match outcome {
                        ConflictResolutionOutcome::ResolvedKeepMine { .. } => {
                            assert!(
                                sent_mutation,
                                "[{}] resolve_conflict({item_id}, keep_mine) must issue a mutating server request",
                                self.vector_id
                            );
                            for op in removed_ops {
                                if is_same_item_or_held_op(op) {
                                    self.completed_change_ids.insert(op.id.clone());
                                }
                            }
                            self.resolved_conflicts.insert((item_id.clone(), kind));
                        }
                        ConflictResolutionOutcome::ResolvedKeepServer { .. } => {
                            for op in removed_ops {
                                self.discarded_change_ids.insert(op.id.clone());
                            }
                            self.resolved_conflicts.insert((item_id.clone(), kind));
                        }
                        ConflictResolutionOutcome::ResolvedKeepBoth { conflict_copy, .. } => {
                            assert!(
                                sent_mutation,
                                "[{}] resolve_conflict({item_id}, keep_both) must issue a mutating server request",
                                self.vector_id
                            );
                            for op in removed_ops {
                                if is_same_item_or_held_op(op) {
                                    self.completed_change_ids.insert(op.id.clone());
                                }
                            }
                            self.conflict_copies_by_origin
                                .entry(item_id.clone())
                                .or_default()
                                .push(conflict_copy.id);
                            self.resolved_conflicts.insert((item_id.clone(), kind));
                        }
                        other => {
                            panic!(
                                "[{}] unexpected conflict resolution outcome for {item_id}: {other:?}",
                                self.vector_id
                            );
                        }
                    }
                }
                Action::UpgradeCapabilities { .. } => {
                    panic!(
                        "[{}] upgrade_capabilities is mobile-only and not expected in Rust tiers",
                        self.vector_id
                    );
                }
            }
        }
    }

    fn assert_expected(&self, expected: &ExpectedOutcome, phase: &str) {
        let requests = self.server.recorded_requests();
        let ctx = format!("[{} @ {phase}]", self.vector_id);

        // 1. Causal request ordering edges.
        for edge in &expected.request_order {
            let before_occ = edge.before_occurrence.unwrap_or(1);
            let after_occ = edge.after_occurrence.unwrap_or(1);
            let before_req = nth_stub_request(&requests, &edge.before, before_occ)
                .unwrap_or_else(|| {
                    panic!(
                        "{ctx} request_order missing before stub {:?} (occurrence {before_occ}); recorded={:?}",
                        edge.before,
                        summarize_requests(&requests)
                    )
                });
            let after_req = nth_stub_request(&requests, &edge.after, after_occ).unwrap_or_else(
                || {
                    panic!(
                        "{ctx} request_order missing after stub {:?} (occurrence {after_occ}); recorded={:?}",
                        edge.after,
                        summarize_requests(&requests)
                    )
                },
            );
            assert!(
                before_req.order_idx < after_req.order_idx,
                "{ctx} request_order violated: {:?}#{} (idx={}) must precede {:?}#{} (idx={}); recorded={:?}",
                edge.before,
                before_occ,
                before_req.order_idx,
                edge.after,
                after_occ,
                after_req.order_idx,
                summarize_requests(&requests)
            );
        }

        // 2. Required stub call counts.
        for mc in &expected.must_call {
            let actual = requests
                .iter()
                .filter(|r| r.stub_id.as_deref() == Some(mc.stub_id.as_str()))
                .count();
            if let Some(exact) = mc.calls {
                assert_eq!(
                    actual,
                    exact,
                    "{ctx} must_call exact count mismatch for stub {:?}; recorded={:?}",
                    mc.stub_id,
                    summarize_requests(&requests)
                );
            }
            if let Some(min) = mc.min_calls {
                assert!(
                    actual >= min,
                    "{ctx} must_call min_calls mismatch for stub {:?}: actual={actual} < min={min}; recorded={:?}",
                    mc.stub_id,
                    summarize_requests(&requests)
                );
            }
            if let Some(max) = mc.max_calls {
                assert!(
                    actual <= max,
                    "{ctx} must_call max_calls mismatch for stub {:?}: actual={actual} > max={max}; recorded={:?}",
                    mc.stub_id,
                    summarize_requests(&requests)
                );
            }
        }

        // 3. Forbidden calls.
        for fc in &expected.must_not_call {
            let forbidden_path = expand_template_str(&fc.path, &self.bindings);
            let hit = requests
                .iter()
                .find(|r| r.method.eq_ignore_ascii_case(&fc.method) && r.path == forbidden_path);
            assert!(
                hit.is_none(),
                "{ctx} must_not_call violated: {} {} was invoked (request={:?})",
                fc.method,
                forbidden_path,
                hit
            );
        }

        // 4. Header & JSON body invariants.
        for inv in &expected.header_invariants {
            match inv {
                HeaderInvariant::HeaderEquals {
                    stub_id,
                    occurrence,
                    header,
                    value,
                } => {
                    let occ = occurrence.unwrap_or(1);
                    let req = nth_stub_request(&requests, stub_id, occ).unwrap_or_else(|| {
                        panic!("{ctx} header_equals missing stub {stub_id:?}#{occ}")
                    });
                    let expected_val = expand_template_str(value, &self.bindings);
                    let actual_val = req.headers.get(&header.to_ascii_lowercase());
                    assert_eq!(
                        actual_val.map(String::as_str),
                        Some(expected_val.as_str()),
                        "{ctx} header_equals mismatch on {stub_id}#{occ} header {header:?}"
                    );
                }
                HeaderInvariant::HeaderPresent {
                    stub_id,
                    occurrence,
                    header,
                } => {
                    let occ = occurrence.unwrap_or(1);
                    let req = nth_stub_request(&requests, stub_id, occ).unwrap_or_else(|| {
                        panic!("{ctx} header_present missing stub {stub_id:?}#{occ}")
                    });
                    let actual = req.headers.get(&header.to_ascii_lowercase());
                    assert!(
                        actual.is_some_and(|v| !v.trim().is_empty()),
                        "{ctx} header_present violated on {stub_id}#{occ}: missing {header:?}"
                    );
                }
                HeaderInvariant::HeaderAbsent {
                    stub_id,
                    occurrence,
                    header,
                } => {
                    let occ = occurrence.unwrap_or(1);
                    let req = nth_stub_request(&requests, stub_id, occ).unwrap_or_else(|| {
                        panic!("{ctx} header_absent missing stub {stub_id:?}#{occ}")
                    });
                    let actual = req.headers.get(&header.to_ascii_lowercase());
                    assert!(
                        actual.is_none(),
                        "{ctx} header_absent violated on {stub_id}#{occ}: {header:?} was {:?}",
                        actual
                    );
                }
                HeaderInvariant::JsonFieldEquals {
                    stub_id,
                    occurrence,
                    path,
                    value,
                } => {
                    let occ = occurrence.unwrap_or(1);
                    let req = nth_stub_request(&requests, stub_id, occ).unwrap_or_else(|| {
                        panic!("{ctx} json_field_equals missing stub {stub_id:?}#{occ}")
                    });
                    let body: Value = serde_json::from_slice(&req.body).unwrap_or_else(|e| {
                        panic!("{ctx} json_field_equals non-JSON body on {stub_id}#{occ}: {e}")
                    });
                    let expanded_path = expand_template_str(path, &self.bindings);
                    let expected_val = expand_template_value(value, &self.bindings);
                    let actual_val = resolve_dotted_json_path(&body, &expanded_path);
                    assert_eq!(
                        actual_val,
                        Some(&expected_val),
                        "{ctx} json_field_equals mismatch on {stub_id}#{occ} path={expanded_path:?} body={body}"
                    );
                }
                HeaderInvariant::IdempotencyKeyReused {
                    first_stub_id,
                    first_occurrence,
                    second_stub_id,
                    second_occurrence,
                } => {
                    let o1 = first_occurrence.unwrap_or(1);
                    let o2 = second_occurrence.unwrap_or(1);
                    let r1 = nth_stub_request(&requests, first_stub_id, o1).unwrap_or_else(|| {
                        panic!("{ctx} idempotency_key_reused missing {first_stub_id:?}#{o1}")
                    });
                    let r2 = nth_stub_request(&requests, second_stub_id, o2).unwrap_or_else(|| {
                        panic!("{ctx} idempotency_key_reused missing {second_stub_id:?}#{o2}")
                    });
                    let k1 = r1.headers.get("idempotency-key").unwrap_or_else(|| {
                        panic!("{ctx} missing Idempotency-Key on {first_stub_id}#{o1}")
                    });
                    let k2 = r2.headers.get("idempotency-key").unwrap_or_else(|| {
                        panic!("{ctx} missing Idempotency-Key on {second_stub_id}#{o2}")
                    });
                    assert_eq!(
                        k1, k2,
                        "{ctx} expected Idempotency-Key reuse between {first_stub_id}#{o1} and {second_stub_id}#{o2}"
                    );
                }
                HeaderInvariant::IdempotencyKeyRotated {
                    first_stub_id,
                    first_occurrence,
                    second_stub_id,
                    second_occurrence,
                } => {
                    let o1 = first_occurrence.unwrap_or(1);
                    let o2 = second_occurrence.unwrap_or(1);
                    let r1 = nth_stub_request(&requests, first_stub_id, o1).unwrap_or_else(|| {
                        panic!("{ctx} idempotency_key_rotated missing {first_stub_id:?}#{o1}")
                    });
                    let r2 = nth_stub_request(&requests, second_stub_id, o2).unwrap_or_else(|| {
                        panic!("{ctx} idempotency_key_rotated missing {second_stub_id:?}#{o2}")
                    });
                    let k1 = r1.headers.get("idempotency-key").unwrap_or_else(|| {
                        panic!("{ctx} missing Idempotency-Key on {first_stub_id}#{o1}")
                    });
                    let k2 = r2.headers.get("idempotency-key").unwrap_or_else(|| {
                        panic!("{ctx} missing Idempotency-Key on {second_stub_id}#{o2}")
                    });
                    assert_ne!(
                        k1, k2,
                        "{ctx} expected Idempotency-Key rotation between {first_stub_id}#{o1} and {second_stub_id}#{o2} (both were {k1:?})"
                    );
                }
            }
        }

        // 5. Pending-change outcomes.
        let all_ops = self.storage.list_pending_changes().unwrap();
        let all_conflicts = self.storage.list_conflicts().unwrap();
        let all_remotes =
            outpost_drive_core::storage::test_support::list_remote_items(&self.storage).unwrap();

        let sync_conflicts: Vec<&ConflictRecord> = all_conflicts
            .iter()
            .filter(|c| c.reason != CONFLICT_REASON_TRASH_SHARE_LINK_IMPACT)
            .collect();
        let share_holds: Vec<&ConflictRecord> = all_conflicts
            .iter()
            .filter(|c| c.reason == CONFLICT_REASON_TRASH_SHARE_LINK_IMPACT)
            .collect();

        for co in &expected.change_outcomes {
            let expected_status = co
                .status
                .as_deref()
                .or_else(|| {
                    co.engine_class_outcome
                        .as_ref()
                        .map(|e| e.interactive.as_str())
                })
                .expect("change_outcome must specify status or engine_class_outcome");

            let actual_status = self.classify_change_status(
                &co.change_id,
                &all_ops,
                &sync_conflicts,
                &share_holds,
                &all_remotes,
            );
            assert_eq!(
                actual_status, expected_status,
                "{ctx} change_outcome status mismatch for {:?}; remaining_ops={:?}",
                co.change_id, all_ops
            );

            let row = all_ops.iter().find(|o| o.id == co.change_id);
            if let Some(expect_job_cleared) = co.job_id_cleared {
                let actual_cleared = row.is_none_or(|r| r.active_job_id.is_none());
                assert_eq!(
                    actual_cleared, expect_job_cleared,
                    "{ctx} job_id_cleared mismatch for {:?} (row={row:?})",
                    co.change_id
                );
            }
            if let Some(expect_rotated) = co.idempotency_key_rotated {
                let init_key = self
                    .initial_idempotency_keys
                    .get(&co.change_id)
                    .expect("initial idempotency key");
                let rotated = if let Some(r) = row {
                    r.idempotency_key
                        .as_deref()
                        .is_some_and(|k| !k.is_empty() && k != init_key.as_str())
                } else {
                    // When the change already completed and left SQLite, verify against
                    // recorded mutating requests carrying Idempotency-Key headers.
                    let seen_keys: Vec<&str> = requests
                        .iter()
                        .filter(|req| is_mutating_method(&req.method))
                        .filter_map(|req| req.headers.get("idempotency-key").map(String::as_str))
                        .collect();
                    seen_keys.contains(&init_key.as_str())
                        && seen_keys
                            .last()
                            .is_some_and(|last| *last != init_key.as_str())
                };
                assert_eq!(
                    rotated, expect_rotated,
                    "{ctx} idempotency_key_rotated mismatch for {:?} (init={init_key:?}, row={row:?})",
                    co.change_id
                );
            }
        }

        // 6. Sync Conflicts & device attribution + stranded children.
        if expected.expect_no_conflicts == Some(true) {
            assert!(
                sync_conflicts.is_empty(),
                "{ctx} expected zero Sync Conflicts, found: {sync_conflicts:?}"
            );
        }

        for ce in &expected.conflicts {
            let expected_state = ce.state.as_deref().unwrap_or("staged");
            let rust_target = self.to_rust_item_id(&ce.item_id);
            let active = sync_conflicts.iter().copied().find(|c| {
                c.item_id == rust_target || self.to_logical_item_id(&c.item_id) == ce.item_id
            });

            match expected_state {
                "staged" => {
                    let conflict = active.unwrap_or_else(|| {
                        panic!(
                            "{ctx} expected staged Sync Conflict for {} ({rust_target}), active={sync_conflicts:?}",
                            ce.item_id
                        )
                    });
                    let actual_kind = self.canonical_conflict_kind(conflict);
                    assert_eq!(
                        actual_kind, ce.kind,
                        "{ctx} Sync Conflict kind mismatch for {}",
                        ce.item_id
                    );
                    if let Some(exp_etag) = &ce.remote_write_etag {
                        assert_eq!(
                            conflict.server_write_etag.as_deref(),
                            Some(exp_etag.as_str()),
                            "{ctx} Sync Conflict remote_write_etag mismatch for {}",
                            ce.item_id
                        );
                    }
                    if let Some(exp_dev) = &ce.last_modified_device_name {
                        assert_eq!(
                            conflict.server_device_name.as_deref(),
                            Some(exp_dev.as_str()),
                            "{ctx} Sync Conflict last_modified_device_name mismatch for {}",
                            ce.item_id
                        );
                    }
                    if let Some(exp_src) = &ce.last_modified_source {
                        assert_eq!(
                            conflict.server_source.as_deref(),
                            Some(exp_src.as_str()),
                            "{ctx} Sync Conflict last_modified_source mismatch for {}",
                            ce.item_id
                        );
                    }
                    if let Some(exp_stranded) = &ce.stranded_children {
                        let actual_stranded =
                            self.collect_stranded_children(&conflict.item_id, &all_ops);
                        let exp_set: BTreeSet<String> = exp_stranded.iter().cloned().collect();
                        assert_eq!(
                            actual_stranded, exp_set,
                            "{ctx} Sync Conflict stranded_children mismatch for {}",
                            ce.item_id
                        );
                    }
                }
                "resolved" => {
                    assert!(
                        active.is_none(),
                        "{ctx} expected resolved Sync Conflict for {}, still active: {active:?}",
                        ce.item_id
                    );
                    assert!(
                        self.resolved_conflicts
                            .contains(&(ce.item_id.clone(), ce.kind.clone())),
                        "{ctx} expected Sync Conflict ({}, {}) to have been resolved; resolved={:?}",
                        ce.item_id,
                        ce.kind,
                        self.resolved_conflicts
                    );
                }
                "absent" => {
                    assert!(
                        active.is_none(),
                        "{ctx} expected absent Sync Conflict for {}, found: {active:?}",
                        ce.item_id
                    );
                }
                other => panic!("{ctx} unknown conflict state expectation {other:?}"),
            }
        }

        // 7. Active Share Link holds.
        for hold_exp in &expected.share_link_holds {
            let rust_target = self.to_rust_item_id(&hold_exp.item_id);
            let active = share_holds
                .iter()
                .copied()
                .find(|c| c.item_id == rust_target);

            match hold_exp.state.as_str() {
                "held" => {
                    let hold = active.unwrap_or_else(|| {
                        panic!(
                            "{ctx} expected active Share Link hold for {}, active_holds={share_holds:?}",
                            hold_exp.item_id
                        )
                    });
                    if let Some(exp_count) = hold_exp.active_share_count {
                        assert_eq!(
                            hold.active_share_count, exp_count,
                            "{ctx} active_share_count mismatch for {}",
                            hold_exp.item_id
                        );
                    }
                }
                "confirmed_revoked" => {
                    assert!(
                        active.is_none(),
                        "{ctx} expected Share Link hold confirmed_revoked for {}, still held: {active:?}",
                        hold_exp.item_id
                    );
                    assert!(
                        self.confirmed_holds.contains(&hold_exp.item_id),
                        "{ctx} expected {} in confirmed_holds",
                        hold_exp.item_id
                    );
                }
                "cancelled_kept" => {
                    assert!(
                        active.is_none(),
                        "{ctx} expected Share Link hold cancelled_kept for {}, still held: {active:?}",
                        hold_exp.item_id
                    );
                    assert!(
                        self.cancelled_holds.contains(&hold_exp.item_id),
                        "{ctx} expected {} in cancelled_holds",
                        hold_exp.item_id
                    );
                }
                "absent" => {
                    assert!(
                        active.is_none(),
                        "{ctx} expected absent Share Link hold for {}, found: {active:?}",
                        hold_exp.item_id
                    );
                }
                other => panic!("{ctx} unknown share_link_hold state {other:?}"),
            }
        }

        // 8. Final local item metadata, logical-to-server ID mapping, write_etag, and bytes.
        for fi in &expected.final_items {
            let mut resolved_sid: Option<String> = fi.server_id.clone();

            if let Some(logical_id) = &fi.logical_id {
                let rust_temp = self.logical_to_rust.get(logical_id).unwrap_or_else(|| {
                    panic!("{ctx} final_items references unknown logical_id {logical_id:?}")
                });
                let mapped = outpost_drive_core::storage::test_support::resolve_temp_id(
                    &self.storage,
                    rust_temp,
                )
                .unwrap();
                if let Some(exp_sid) = &fi.server_id {
                    assert_eq!(
                        mapped.as_deref(),
                        Some(exp_sid.as_str()),
                        "{ctx} temp_id_mapping mismatch for logical_id {logical_id:?} ({rust_temp})"
                    );
                }
                if resolved_sid.is_none() {
                    resolved_sid = mapped;
                }
            }

            if let Some(origin) = &fi.conflict_copy_of {
                let copies = self
                    .conflict_copies_by_origin
                    .get(origin)
                    .unwrap_or_else(|| {
                        panic!(
                            "{ctx} expected conflict_copy_of {origin:?}, none recorded ({:?})",
                            self.conflict_copies_by_origin
                        )
                    });
                if let Some(sid) = &resolved_sid {
                    assert!(
                        copies.contains(sid),
                        "{ctx} expected {sid} to be recorded as conflict copy of {origin:?}; copies={copies:?}"
                    );
                } else {
                    resolved_sid = copies.first().cloned();
                }
            }

            let sid = resolved_sid
                .unwrap_or_else(|| panic!("{ctx} final_item could not resolve server_id: {fi:?}"));

            let remote_item = self.storage.get_remote_item(&sid).unwrap();
            let offline_file =
                outpost_drive_core::storage::test_support::get_offline_file(&self.storage, &sid)
                    .unwrap();

            if fi.trashed == Some(true) {
                assert!(
                    remote_item.is_none(),
                    "{ctx} expected item {sid} to be trashed (removed locally), still present: {remote_item:?}"
                );
                continue;
            }

            if fi.trashed == Some(false) {
                assert!(
                    remote_item.is_some(),
                    "{ctx} expected item {sid} to NOT be trashed, but it is absent"
                );
            }

            let needs_item = fi.parent_id.is_some()
                || fi.name.is_some()
                || fi.kind.is_some()
                || fi.write_etag.is_some()
                || fi.content_sha256.is_some();

            if needs_item {
                let item = remote_item.as_ref().unwrap_or_else(|| {
                    panic!("{ctx} expected final item {sid} to exist in AccountStorage")
                });
                if let Some(exp_parent) = &fi.parent_id {
                    let expected_str = exp_parent.as_deref().unwrap_or("");
                    assert_eq!(
                        item.parent_id, expected_str,
                        "{ctx} final item {sid} parent_id mismatch"
                    );
                }
                if let Some(exp_name) = &fi.name {
                    assert_eq!(item.name, *exp_name, "{ctx} final item {sid} name mismatch");
                }
                if let Some(exp_kind) = &fi.kind {
                    assert_eq!(item.kind, *exp_kind, "{ctx} final item {sid} kind mismatch");
                }
                if let Some(exp_etag) = &fi.write_etag {
                    assert_eq!(
                        item.write_etag.as_deref(),
                        Some(exp_etag.as_str()),
                        "{ctx} final item {sid} write_etag mismatch"
                    );
                }
                if let Some(exp_sha) = &fi.content_sha256 {
                    let actual_sha = item.content_sha256.as_deref().or_else(|| {
                        offline_file
                            .as_ref()
                            .and_then(|o| o.content_sha256.as_deref())
                    });
                    assert_eq!(
                        actual_sha,
                        Some(exp_sha.as_str()),
                        "{ctx} final item {sid} content_sha256 metadata mismatch"
                    );
                    if self.server.was_uploaded(&sid) {
                        let uploaded = self.server.uploaded_bytes(&sid).unwrap_or_else(|| {
                            panic!(
                                "{ctx} final item {sid} was uploaded but no request bytes were captured"
                            )
                        });
                        let uploaded_sha = sha256_hex(&uploaded);
                        assert!(
                            uploaded_sha.eq_ignore_ascii_case(exp_sha),
                            "{ctx} final item {sid} uploaded bytes SHA-256 mismatch: actual={uploaded_sha} expected={exp_sha}"
                        );
                    }
                    if let Some(local_bytes) = self.local_content.read_offline_bytes(&sid).unwrap()
                    {
                        let local_sha = sha256_hex(&local_bytes);
                        assert!(
                            local_sha.eq_ignore_ascii_case(exp_sha),
                            "{ctx} final item {sid} local offline bytes SHA-256 mismatch: actual={local_sha} expected={exp_sha}"
                        );
                    }
                }
            }

            assert!(
                fi.tags.is_none(),
                "{ctx} final_items.tags assertion on {sid} is not yet supported by Rust RemoteDriveItem"
            );

            if let Some(exp_utf8) = &fi.content_utf8 {
                let local_bytes = self.local_content.read_offline_bytes(&sid).unwrap();
                let uploaded_bytes = self.server.uploaded_bytes(&sid);
                if self.server.was_uploaded(&sid) {
                    assert!(
                        uploaded_bytes.is_some(),
                        "{ctx} final item {sid} was uploaded but no request bytes were captured"
                    );
                }
                assert!(
                    local_bytes.is_some() || uploaded_bytes.is_some(),
                    "{ctx} final item {sid} expected content_utf8={exp_utf8:?}, but neither local offline bytes nor uploaded bytes were found"
                );
                if let Some(bytes) = local_bytes {
                    let actual_utf8 = String::from_utf8(bytes).unwrap_or_else(|e| {
                        panic!("{ctx} final item {sid} local offline non-UTF-8 bytes: {e}")
                    });
                    assert_eq!(
                        actual_utf8, *exp_utf8,
                        "{ctx} final item {sid} local offline content_utf8 mismatch"
                    );
                }
                if let Some(bytes) = uploaded_bytes {
                    let actual_utf8 = String::from_utf8(bytes).unwrap_or_else(|e| {
                        panic!("{ctx} final item {sid} uploaded non-UTF-8 bytes: {e}")
                    });
                    assert_eq!(
                        actual_utf8, *exp_utf8,
                        "{ctx} final item {sid} uploaded content_utf8 mismatch"
                    );
                }
            }
        }

        // 9. Instance reachability.
        if let Some(expect_reachable) = expected.instance_reachable {
            let actual_reachable = !self.last_drain_stopped_transient;
            assert_eq!(
                actual_reachable, expect_reachable,
                "{ctx} instance_reachable mismatch"
            );
        }
    }

    fn classify_change_status(
        &self,
        change_id: &str,
        all_ops: &[PendingChangeRecord],
        sync_conflicts: &[&ConflictRecord],
        share_holds: &[&ConflictRecord],
        all_remotes: &[RemoteDriveItem],
    ) -> &'static str {
        let Some(row) = all_ops.iter().find(|o| o.id == change_id) else {
            if self.discarded_change_ids.contains(change_id) {
                return "discarded";
            }
            assert!(
                self.completed_change_ids.contains(change_id),
                "[{}] pending change {change_id:?} vanished without being recorded as completed or discarded",
                self.vector_id
            );
            return "completed";
        };

        match row.state.as_str() {
            STATE_CONFLICT => "conflict",
            STATE_TRASH_IMPACT_HOLD => "held_share_link",
            STATE_FAILED => "parked_failed",
            STATE_QUEUED | STATE_IN_PROGRESS | STATE_WAITING_JOB => {
                if is_op_blocked_by_records(row, sync_conflicts, all_ops, all_remotes) {
                    "blocked_by_conflict"
                } else if is_op_blocked_by_records(row, share_holds, all_ops, all_remotes) {
                    "blocked_by_hold"
                } else {
                    "retained_retryable"
                }
            }
            other => panic!(
                "[{}] unexpected pending_change state {other:?} on {change_id}",
                self.vector_id
            ),
        }
    }

    fn collect_stranded_children(
        &self,
        root_conflict_item_id: &str,
        all_ops: &[PendingChangeRecord],
    ) -> BTreeSet<String> {
        let mut subtree: BTreeSet<String> = BTreeSet::new();
        subtree.insert(root_conflict_item_id.to_string());
        loop {
            let before = subtree.len();
            for op in all_ops {
                if let (Some(id), Some(pid)) = (op.item_id.as_deref(), op.parent_id.as_deref()) {
                    if subtree.contains(pid) {
                        subtree.insert(id.to_string());
                    }
                }
            }
            if subtree.len() == before {
                break;
            }
        }
        subtree.remove(root_conflict_item_id);
        subtree
            .into_iter()
            .map(|id| self.to_logical_item_id(&id))
            .collect()
    }
}

fn is_op_blocked_by_records(
    op: &PendingChangeRecord,
    records: &[&ConflictRecord],
    all_ops: &[PendingChangeRecord],
    all_remotes: &[RemoteDriveItem],
) -> bool {
    if records.is_empty() {
        return false;
    }
    let mut blocked_ids: BTreeSet<&str> = BTreeSet::new();
    for r in records {
        blocked_ids.insert(r.item_id.as_str());
        if let Some(sid) = r.server_item_id.as_deref().filter(|s| !s.is_empty()) {
            blocked_ids.insert(sid);
        }
    }
    let mut parent_map: BTreeMap<&str, &str> = BTreeMap::new();
    for item in all_remotes {
        if !item.parent_id.is_empty() {
            parent_map.insert(item.id.as_str(), item.parent_id.as_str());
        }
    }
    for o in all_ops {
        if let (Some(id), Some(pid)) = (
            o.item_id.as_deref().filter(|s| !s.is_empty()),
            o.parent_id.as_deref().filter(|s| !s.is_empty()),
        ) {
            parent_map.entry(id).or_insert(pid);
        }
    }

    let mut roots: Vec<&str> = Vec::new();
    if let Some(id) = op.item_id.as_deref().filter(|s| !s.is_empty()) {
        roots.push(id);
    }
    if let Some(pid) = op.parent_id.as_deref().filter(|s| !s.is_empty()) {
        roots.push(pid);
    }
    if let Some(dpid) = op
        .destination_parent_id
        .as_deref()
        .filter(|s| !s.is_empty())
    {
        roots.push(dpid);
    }

    for start in roots {
        let mut cur = Some(start);
        let mut seen = BTreeSet::new();
        while let Some(node) = cur {
            if !seen.insert(node) {
                break;
            }
            if blocked_ids.contains(node) {
                return true;
            }
            cur = parent_map.get(node).copied();
        }
    }
    false
}

fn build_engine(
    instance_url: &InstanceUrl,
    device_name: &str,
    storage: Arc<AccountStorage>,
    content_store: Arc<dyn ContentStore>,
    replay_config: ReplayConfig,
    clock: Arc<dyn Clock>,
) -> OfflineWriteEngine {
    let client = DriveHttpClient::new(
        DriveClientConfig::new(instance_url.clone())
            .with_device(DeviceMetadata::current(device_name, "0.1.0-contract")),
    )
    .expect("build DriveHttpClient");
    OfflineWriteEngine::with_clock(client, storage, content_store, replay_config, clock)
}

fn compute_virtual_path(
    parent_id: Option<&str>,
    name: &str,
    virtual_parent: &BTreeMap<String, Option<String>>,
    virtual_name: &BTreeMap<String, String>,
) -> String {
    let mut parts = vec![name.to_string()];
    let mut cur = parent_id.map(str::to_string);
    let mut seen = BTreeSet::new();
    while let Some(pid) = cur {
        if pid.is_empty() || !seen.insert(pid.clone()) {
            break;
        }
        if let Some(pname) = virtual_name.get(&pid) {
            parts.push(pname.clone());
        }
        cur = virtual_parent.get(&pid).cloned().flatten();
    }
    parts.reverse();
    parts.join("/")
}

fn nth_stub_request<'a>(
    requests: &'a [RecordedRequest],
    stub_id: &str,
    occurrence: usize,
) -> Option<&'a RecordedRequest> {
    assert!(occurrence >= 1, "occurrence is 1-indexed");
    requests
        .iter()
        .filter(|r| r.stub_id.as_deref() == Some(stub_id))
        .nth(occurrence - 1)
}

fn resolve_dotted_json_path<'a>(root: &'a Value, dotted_path: &str) -> Option<&'a Value> {
    let mut cur = root;
    for segment in dotted_path.split('.') {
        cur = cur.get(segment)?;
    }
    Some(cur)
}

fn summarize_requests(requests: &[RecordedRequest]) -> Vec<String> {
    requests
        .iter()
        .map(|r| {
            if r.query.is_empty() {
                format!(
                    "#{} {} {} (stub={:?})",
                    r.order_idx, r.method, r.path, r.stub_id
                )
            } else {
                format!(
                    "#{} {} {} query={:?} (stub={:?})",
                    r.order_idx, r.method, r.path, r.query, r.stub_id
                )
            }
        })
        .collect()
}

fn discover_vector_files() -> Vec<PathBuf> {
    let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let vectors_dir = manifest_dir
        .join("../../..")
        .join("testdata/drive-offline-contract/vectors");
    let entries = fs::read_dir(&vectors_dir).unwrap_or_else(|e| {
        panic!(
            "failed to read contract vectors directory {}: {e}",
            vectors_dir.display()
        )
    });
    let mut paths: Vec<PathBuf> = entries
        .map(|res| res.expect("read_dir entry").path())
        .filter(|p| p.extension().and_then(|e| e.to_str()) == Some("json"))
        .collect();
    paths.sort();
    assert!(
        !paths.is_empty(),
        "contract vector catalog at {} must not be empty",
        vectors_dir.display()
    );
    paths
}

async fn run_single_vector(vector: &ContractVector) {
    let mut runner = VectorRunner::setup(vector).await;
    runner.execute_actions(vector).await;
    runner.assert_expected(&vector.expected, "final");

    for jt in &vector.scripted_server.job_transitions {
        if let Some(min_lookups) = jt.min_job_lookups {
            let actual = runner.server.job_lookup_count(&jt.job_id);
            assert!(
                actual >= min_lookups,
                "[{}] job {} min_job_lookups violated: actual={actual} < min={min_lookups}",
                vector.metadata.id,
                jt.job_id
            );
        }
    }

    let unmatched = runner.server.unmatched_mutations();
    assert!(
        unmatched.is_empty(),
        "[{}] unexpected unmatched mutating HTTP requests:\n{}",
        vector.metadata.id,
        unmatched.join("\n")
    );
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum VectorTier {
    CoreReplay,
    TusWire,
    ConflictResolution,
    MobileCapabilityGate,
}

fn classify_vector_tier(tier: &str) -> Result<VectorTier, String> {
    match tier {
        "core_replay" => Ok(VectorTier::CoreReplay),
        "tus_wire" => Ok(VectorTier::TusWire),
        "conflict_resolution" => Ok(VectorTier::ConflictResolution),
        "mobile_capability_gate" => Ok(VectorTier::MobileCapabilityGate),
        unknown => Err(format!(
            "unknown contract vector tier {unknown:?} (adapters must fail on unknown tiers)"
        )),
    }
}

#[test]
fn unknown_contract_vector_tier_is_rejected() {
    assert_eq!(
        classify_vector_tier("core_replay"),
        Ok(VectorTier::CoreReplay)
    );
    assert_eq!(classify_vector_tier("tus_wire"), Ok(VectorTier::TusWire));
    assert_eq!(
        classify_vector_tier("conflict_resolution"),
        Ok(VectorTier::ConflictResolution)
    );
    assert_eq!(
        classify_vector_tier("mobile_capability_gate"),
        Ok(VectorTier::MobileCapabilityGate)
    );
    let err =
        classify_vector_tier("future_unknown_tier").expect_err("unknown tier must be rejected");
    assert!(err.contains("unknown contract vector tier"));
}

#[tokio::test]
async fn rust_offline_drive_contract_vectors_zero_skip_conformance() {
    let files = discover_vector_files();
    let mut seen_ids = BTreeSet::new();
    let mut executed_core_replay = 0usize;
    let mut executed_tus_wire = 0usize;
    let mut executed_conflict_resolution = 0usize;
    let mut skipped_mobile_only = 0usize;

    for path in &files {
        let stem = path
            .file_stem()
            .and_then(|s| s.to_str())
            .expect("UTF-8 filename stem");
        let raw = fs::read_to_string(path)
            .unwrap_or_else(|e| panic!("failed to read {}: {e}", path.display()));
        let vector = parse_contract_vector(&raw, path);

        assert_eq!(
            vector.metadata.id,
            stem,
            "vector metadata.id must match filename stem in {}",
            path.display()
        );
        assert!(
            seen_ids.insert(vector.metadata.id.clone()),
            "duplicate vector metadata.id: {}",
            vector.metadata.id
        );

        let tier = classify_vector_tier(&vector.metadata.tier)
            .unwrap_or_else(|msg| panic!("{msg} in {}", path.display()));
        match tier {
            VectorTier::CoreReplay => {
                run_single_vector(&vector).await;
                executed_core_replay += 1;
            }
            VectorTier::TusWire => {
                run_single_vector(&vector).await;
                executed_tus_wire += 1;
            }
            VectorTier::ConflictResolution => {
                run_single_vector(&vector).await;
                executed_conflict_resolution += 1;
            }
            VectorTier::MobileCapabilityGate => {
                skipped_mobile_only += 1;
            }
        }
    }

    let total_executed = executed_core_replay + executed_tus_wire + executed_conflict_resolution;
    assert_eq!(
        total_executed + skipped_mobile_only,
        files.len(),
        "every discovered vector must be accounted for with zero skips"
    );
    assert!(
        executed_core_replay >= 19,
        "expected at least 19 core_replay vectors, got {executed_core_replay}"
    );
    assert!(
        executed_tus_wire >= 1,
        "expected at least 1 tus_wire vector, got {executed_tus_wire}"
    );
    assert!(
        executed_conflict_resolution >= 4,
        "expected at least 4 conflict_resolution vectors, got {executed_conflict_resolution}"
    );
    assert!(
        total_executed >= 24,
        "expected at least 24 Rust-tier vectors to run, got {total_executed}"
    );
    assert!(
        skipped_mobile_only >= 1,
        "expected at least 1 mobile_capability_gate vector, got {skipped_mobile_only}"
    );
}
