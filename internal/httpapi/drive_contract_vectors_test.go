package httpapi

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/jsonschema-go/jsonschema"

	"github.com/tumbleweedlabs/outpost/internal/auth"
	"github.com/tumbleweedlabs/outpost/internal/authctx"
	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/drive"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
	"github.com/tumbleweedlabs/outpost/internal/shares"
)

const (
	driveContractSchemaRelPath  = "testdata/drive-offline-contract/schema.json"
	driveContractVectorsRelDir  = "testdata/drive-offline-contract/vectors"
	driveContractOpenAPIRelPath = "api/openapi.json"
	driveContractDraft202012URI = "https://json-schema.org/draft/2020-12/schema"
)

var (
	driveContractTemplateRe = regexp.MustCompile(`\{\{([a-zA-Z0-9_]+)\}\}`)
	driveContractUUIDRe     = regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`)
)

// draft202012AllowedKeywords lists standard JSON Schema Draft 2020-12 keywords
// permitted in schema.json ("format" is intentionally excluded so regex pattern
// constraints are enforced instead).
var draft202012AllowedKeywords = map[string]bool{
	"$schema": true, "$id": true, "$ref": true, "$defs": true, "$comment": true,
	"title": true, "description": true, "default": true, "examples": true,
	"type": true, "enum": true, "const": true,
	"properties": true, "patternProperties": true, "additionalProperties": true,
	"required": true, "propertyNames": true, "minProperties": true, "maxProperties": true,
	"dependentRequired": true, "dependentSchemas": true,
	"items": true, "prefixItems": true, "minItems": true, "maxItems": true, "uniqueItems": true, "contains": true,
	"minLength": true, "maxLength": true, "pattern": true,
	"minimum": true, "maximum": true, "exclusiveMinimum": true, "exclusiveMaximum": true, "multipleOf": true,
	"allOf": true, "anyOf": true, "oneOf": true, "not": true,
	"if": true, "then": true, "else": true,
}

type driveContractVector struct {
	Metadata       driveContractMetadata       `json:"metadata"`
	InitialState   driveContractInitialState   `json:"initial_state"`
	ScriptedServer driveContractScriptedServer `json:"scripted_server"`
	Actions        []driveContractAction       `json:"actions,omitempty"`
	Expected       driveContractExpected       `json:"expected"`
}

type driveContractMetadata struct {
	ID           string                     `json:"id"`
	Title        string                     `json:"title"`
	Description  string                     `json:"description"`
	Tier         string                     `json:"tier"`
	Capabilities []string                   `json:"capabilities,omitempty"`
	UploadLimits *driveContractUploadLimits `json:"upload_limits,omitempty"`
	DeviceName   *string                    `json:"device_name,omitempty"`
	Now          string                     `json:"now,omitempty"`
}

type driveContractUploadLimits struct {
	SimpleUploadMaxBytes *int64 `json:"simple_upload_max_bytes,omitempty"`
	TUSChunkSizeBytes    *int64 `json:"tus_chunk_size_bytes,omitempty"`
}

type driveContractInitialState struct {
	RemoteItems    []driveContractRemoteItem    `json:"remote_items,omitempty"`
	StagedFiles    []driveContractStagedFile    `json:"staged_files,omitempty"`
	PendingChanges []driveContractPendingChange `json:"pending_changes"`
}

type driveContractRemoteItem struct {
	ID            string  `json:"id"`
	ParentID      *string `json:"parent_id,omitempty"`
	Name          string  `json:"name"`
	Kind          string  `json:"kind"`
	SizeBytes     *int64  `json:"size_bytes,omitempty"`
	Path          string  `json:"path"`
	ContentSHA256 string  `json:"content_sha256,omitempty"`
	ContentUTF8   *string `json:"content_utf8,omitempty"`
	ContentBase64 *string `json:"content_base64,omitempty"`
}

type driveContractStagedFile struct {
	Ref           string  `json:"ref"`
	ContentUTF8   *string `json:"content_utf8,omitempty"`
	ContentBase64 *string `json:"content_base64,omitempty"`
	ContentSHA256 string  `json:"content_sha256,omitempty"`
	MIMEType      string  `json:"mime_type,omitempty"`
}

type driveContractPendingChange struct {
	ID                  string  `json:"id"`
	Op                  string  `json:"op"`
	ItemID              string  `json:"item_id"`
	ParentID            *string `json:"parent_id,omitempty"`
	DestinationParentID *string `json:"destination_parent_id,omitempty"`
	Name                string  `json:"name,omitempty"`
	PreviousName        string  `json:"previous_name,omitempty"`
	StagedFileRef       string  `json:"staged_file_ref,omitempty"`
	BaseWriteETag       string  `json:"base_write_etag,omitempty"`
	BaseContentSHA256   string  `json:"base_content_sha256,omitempty"`
	IdempotencyKey      string  `json:"idempotency_key,omitempty"`
	ShareLinkConfirmed  bool    `json:"share_link_confirmed,omitempty"`
	ExistingJobID       string  `json:"existing_job_id,omitempty"`
}

type driveContractScriptedServer struct {
	Bindings              map[string]string                   `json:"bindings,omitempty"`
	Stubs                 []driveContractStub                 `json:"stubs"`
	JobTransitions        []driveContractJobTransition        `json:"job_transitions,omitempty"`
	ObservationalDefaults *driveContractObservationalDefaults `json:"observational_defaults,omitempty"`
}

type driveContractStub struct {
	ID             string                 `json:"id"`
	AfterStub      string                 `json:"after_stub,omitempty"`
	When           driveContractStubMatch `json:"when"`
	Times          *int                   `json:"times,omitempty"`
	Repeat         bool                   `json:"repeat,omitempty"`
	FaultInjection bool                   `json:"fault_injection,omitempty"`
	NetworkError   string                 `json:"network_error,omitempty"`
	Respond        *driveContractResponse `json:"respond,omitempty"`
}

type driveContractStubMatch struct {
	Method       string            `json:"method"`
	Path         string            `json:"path"`
	Query        map[string]string `json:"query,omitempty"`
	Headers      map[string]string `json:"headers,omitempty"`
	BodyJSON     map[string]any    `json:"body_json,omitempty"`
	TUSMetadata  map[string]string `json:"tus_metadata,omitempty"`
	UploadLength *int64            `json:"upload_length,omitempty"`
	UploadOffset *int64            `json:"upload_offset,omitempty"`
}

type driveContractResponse struct {
	Status     int               `json:"status"`
	Headers    map[string]string `json:"headers,omitempty"`
	BodyJSON   any               `json:"body_json,omitempty"`
	BodyRaw    *string           `json:"body_raw,omitempty"`
	BodyBase64 *string           `json:"body_base64,omitempty"`
}

type driveContractJobTransition struct {
	JobID         string                 `json:"job_id"`
	Kind          string                 `json:"kind"`
	Operation     string                 `json:"operation,omitempty"`
	ItemName      string                 `json:"item_name,omitempty"`
	MinJobLookups *int                   `json:"min_job_lookups,omitempty"`
	Steps         []driveContractJobStep `json:"steps"`
}

type driveContractJobStep struct {
	Status         string         `json:"status,omitempty"`
	HTTPStatus     *int           `json:"http_status,omitempty"`
	FaultInjection bool           `json:"fault_injection,omitempty"`
	ErrorCode      string         `json:"error_code,omitempty"`
	Attempts       *int64         `json:"attempts,omitempty"`
	MaxAttempts    *int64         `json:"max_attempts,omitempty"`
	LastError      *string        `json:"last_error,omitempty"`
	Progress       map[string]any `json:"progress,omitempty"`
	Repeat         bool           `json:"repeat,omitempty"`
}

type driveContractObservationalDefaults struct {
	DriveJobs                []map[string]any `json:"drive_jobs,omitempty"`
	Items                    []map[string]any `json:"items,omitempty"`
	StrictUnmatchedMutations *bool            `json:"strict_unmatched_mutations,omitempty"`
}

type driveContractAction struct {
	Type         string                 `json:"type"`
	MaxPasses    *int                   `json:"max_passes,omitempty"`
	ItemID       string                 `json:"item_id,omitempty"`
	Resolution   string                 `json:"resolution,omitempty"`
	DeviceName   *string                `json:"device_name,omitempty"`
	Capabilities []string               `json:"capabilities,omitempty"`
	Expect       *driveContractExpected `json:"expect,omitempty"`
}

type driveContractExpected struct {
	RequestOrder      []driveContractOrderEdge      `json:"request_order,omitempty"`
	MustCall          []driveContractCallCount      `json:"must_call,omitempty"`
	MustNotCall       []driveContractForbiddenCall  `json:"must_not_call,omitempty"`
	HeaderInvariants  []driveContractHeaderCheck    `json:"header_invariants,omitempty"`
	ChangeOutcomes    []driveContractChangeOutcome  `json:"change_outcomes,omitempty"`
	Conflicts         []driveContractConflictExpect `json:"conflicts,omitempty"`
	ExpectNoConflicts bool                          `json:"expect_no_conflicts,omitempty"`
	ShareLinkHolds    []driveContractShareHold      `json:"share_link_holds,omitempty"`
	FinalItems        []driveContractFinalItem      `json:"final_items,omitempty"`
	InstanceReachable *bool                         `json:"instance_reachable,omitempty"`
}

type driveContractOrderEdge struct {
	Before           string `json:"before"`
	BeforeOccurrence *int   `json:"before_occurrence,omitempty"`
	After            string `json:"after"`
	AfterOccurrence  *int   `json:"after_occurrence,omitempty"`
}

type driveContractCallCount struct {
	StubID   string `json:"stub_id"`
	Calls    *int   `json:"calls,omitempty"`
	MinCalls *int   `json:"min_calls,omitempty"`
	MaxCalls *int   `json:"max_calls,omitempty"`
}

type driveContractForbiddenCall struct {
	Method string `json:"method"`
	Path   string `json:"path"`
}

type driveContractHeaderCheck struct {
	Kind             string `json:"kind"`
	StubID           string `json:"stub_id,omitempty"`
	Occurrence       *int   `json:"occurrence,omitempty"`
	Header           string `json:"header,omitempty"`
	Path             string `json:"path,omitempty"`
	Value            any    `json:"value,omitempty"`
	FirstStubID      string `json:"first_stub_id,omitempty"`
	FirstOccurrence  *int   `json:"first_occurrence,omitempty"`
	SecondStubID     string `json:"second_stub_id,omitempty"`
	SecondOccurrence *int   `json:"second_occurrence,omitempty"`
}

type driveContractChangeOutcome struct {
	ChangeID              string         `json:"change_id"`
	Status                string         `json:"status,omitempty"`
	EngineClassOutcome    map[string]any `json:"engine_class_outcome,omitempty"`
	JobIDCleared          *bool          `json:"job_id_cleared,omitempty"`
	IdempotencyKeyRotated *bool          `json:"idempotency_key_rotated,omitempty"`
}

type driveContractConflictExpect struct {
	ItemID                 string   `json:"item_id"`
	Kind                   string   `json:"kind"`
	State                  string   `json:"state,omitempty"`
	RemoteWriteETag        string   `json:"remote_write_etag,omitempty"`
	LastModifiedDeviceName string   `json:"last_modified_device_name,omitempty"`
	LastModifiedSource     string   `json:"last_modified_source,omitempty"`
	StrandedChildren       []string `json:"stranded_children,omitempty"`
}

type driveContractShareHold struct {
	ItemID           string `json:"item_id"`
	State            string `json:"state"`
	ActiveShareCount *int   `json:"active_share_count,omitempty"`
}

type driveContractFinalItem struct {
	LogicalID      string  `json:"logical_id,omitempty"`
	ServerID       string  `json:"server_id,omitempty"`
	ParentID       *string `json:"parent_id,omitempty"`
	ContentSHA256  string  `json:"content_sha256,omitempty"`
	ContentUTF8    *string `json:"content_utf8,omitempty"`
	ConflictCopyOf string  `json:"conflict_copy_of,omitempty"`
}

// openAPIDoc is the subset of committed api/openapi.json needed to validate
// scripted offline Drive contract stubs.
type openAPIDoc struct {
	Paths      map[string]map[string]openAPIOperation `json:"paths"`
	Components struct {
		Schemas map[string]map[string]any `json:"schemas"`
	} `json:"components"`
}

type openAPIOperation struct {
	OperationID string                     `json:"operationId"`
	Parameters  []openAPIParameter         `json:"parameters"`
	Security    []map[string][]string      `json:"security"`
	RequestBody *openAPIRequestBody        `json:"requestBody"`
	Responses   map[string]openAPIResponse `json:"responses"`
}

type openAPIParameter struct {
	Name   string         `json:"name"`
	In     string         `json:"in"`
	Schema map[string]any `json:"schema"`
}

type openAPIRequestBody struct {
	Content map[string]openAPIMediaType `json:"content"`
}

type openAPIResponse struct {
	Headers map[string]any              `json:"headers"`
	Content map[string]openAPIMediaType `json:"content"`
}

type openAPIMediaType struct {
	Schema map[string]any `json:"schema"`
}

type problemRouteFamily string

const (
	routeFamilyDrive  problemRouteFamily = "drive"
	routeFamilyUpload problemRouteFamily = "upload"
	routeFamilyTUS    problemRouteFamily = "tus"
	routeFamilyShares problemRouteFamily = "shares"
	routeFamilyJobs   problemRouteFamily = "jobs"
)

type problemSpec struct {
	Status             int
	Code               string
	Extensions         map[string]string // field name -> JSON type ("string" | "integer" | "boolean")
	RequiredExtensions map[string]bool   // extension fields always emitted by Go for this (status, code)
}

type driveContractValidator struct {
	schema       *jsonschema.Resolved
	openapi      openAPIDoc
	openapiDefs  map[string]any
	problemCache map[problemRouteFamily]map[int]map[string]problemSpec
	schemaMu     sync.RWMutex
	schemaCache  map[string]*jsonschema.Resolved
	capabilities map[string]struct{}
}

type contractStubAuthenticator struct {
	principal *authctx.Principal
}

func (a contractStubAuthenticator) Authenticate(_ context.Context, _ *http.Request) (*authctx.Principal, error) {
	if a.principal == nil {
		return nil, authctx.ErrUnauthenticated
	}
	return a.principal, nil
}

func newDriveContractValidator(t *testing.T, repoRoot string) *driveContractValidator {
	t.Helper()

	schemaPath := filepath.Join(repoRoot, driveContractSchemaRelPath)
	schemaBytes, err := os.ReadFile(schemaPath)
	if err != nil {
		t.Fatalf("read contract schema %s: %v", schemaPath, err)
	}
	resolved, err := compileAndAuditContractSchema(schemaBytes)
	if err != nil {
		t.Fatalf("compile contract schema %s: %v", schemaPath, err)
	}

	openAPIPath := filepath.Join(repoRoot, driveContractOpenAPIRelPath)
	openAPIBytes, err := os.ReadFile(openAPIPath)
	if err != nil {
		t.Fatalf("read OpenAPI spec %s: %v", openAPIPath, err)
	}
	var doc openAPIDoc
	if err := json.Unmarshal(openAPIBytes, &doc); err != nil {
		t.Fatalf("parse OpenAPI spec %s: %v", openAPIPath, err)
	}

	caps := make(map[string]struct{})
	for _, capName := range instanceCapabilities() {
		caps[capName] = struct{}{}
	}
	defs := make(map[string]any, len(doc.Components.Schemas))
	for name, def := range doc.Components.Schemas {
		defs[name] = rewriteOpenAPIRefs(def)
	}

	return &driveContractValidator{
		schema:       resolved,
		openapi:      doc,
		openapiDefs:  defs,
		problemCache: buildRealProblemCatalog(t),
		schemaCache:  make(map[string]*jsonschema.Resolved),
		capabilities: caps,
	}
}

func compileAndAuditContractSchema(schemaBytes []byte) (*jsonschema.Resolved, error) {
	var raw map[string]any
	if err := json.Unmarshal(schemaBytes, &raw); err != nil {
		return nil, fmt.Errorf("unmarshal raw schema: %w", err)
	}
	if got, _ := raw["$schema"].(string); got != driveContractDraft202012URI {
		return nil, fmt.Errorf("schema $schema = %q, want %q", got, driveContractDraft202012URI)
	}
	if err := auditSchemaKeywords(raw, "$"); err != nil {
		return nil, err
	}

	var s jsonschema.Schema
	if err := json.Unmarshal(schemaBytes, &s); err != nil {
		return nil, fmt.Errorf("unmarshal jsonschema.Schema: %w", err)
	}
	resolved, err := s.Resolve(&jsonschema.ResolveOptions{ValidateDefaults: true})
	if err != nil {
		return nil, fmt.Errorf("resolve Draft 2020-12 schema: %w", err)
	}
	return resolved, nil
}

// auditSchemaKeywords walks every schema object in schema.json and rejects both
// "format" (since jsonschema-go does not enforce format assertions) and any
// unknown/misspelled Draft 2020-12 keyword.
func auditSchemaKeywords(node any, path string) error {
	obj, ok := node.(map[string]any)
	if !ok {
		return nil
	}
	for k, v := range obj {
		if k == "format" {
			return fmt.Errorf("schema uses unsupported format assertion at %s.format; use regex pattern instead", path)
		}
		if !draft202012AllowedKeywords[k] {
			return fmt.Errorf("schema uses unknown Draft 2020-12 keyword %q at %s", k, path)
		}
		switch k {
		case "properties", "$defs", "patternProperties", "dependentSchemas":
			if subMap, ok := v.(map[string]any); ok {
				for name, subSchema := range subMap {
					if err := auditSchemaKeywords(subSchema, path+"."+k+"."+name); err != nil {
						return err
					}
				}
			}
		case "allOf", "anyOf", "oneOf", "prefixItems":
			if arr, ok := v.([]any); ok {
				for i, subSchema := range arr {
					if err := auditSchemaKeywords(subSchema, fmt.Sprintf("%s.%s[%d]", path, k, i)); err != nil {
						return err
					}
				}
			}
		case "items", "additionalProperties", "propertyNames", "not", "if", "then", "else", "contains":
			if err := auditSchemaKeywords(v, path+"."+k); err != nil {
				return err
			}
		}
	}
	return nil
}

// buildRealProblemCatalog invokes the real in-package Go error mappers and
// mounted HTTP handlers (mapDriveError, uploadProblem, tusProblem,
// checkTUSVersion, mapSharesError, validateExpectedWriteETags, and real
// registerDriveTUS/registerDriveUpload/getJob/auth handlers via NewRouter) to
// derive the authoritative per-route-family (status, code) catalog and RFC 9457
// extension fields.
func buildRealProblemCatalog(t *testing.T) map[problemRouteFamily]map[int]map[string]problemSpec {
	t.Helper()

	catalog := map[problemRouteFamily]map[int]map[string]problemSpec{
		routeFamilyDrive:  {},
		routeFamilyUpload: {},
		routeFamilyTUS:    {},
		routeFamilyShares: {},
		routeFamilyJobs:   {},
	}

	standardKeys := map[string]bool{
		"type": true, "title": true, "status": true, "detail": true,
		"request_id": true, "code": true, "errors": true,
		"min_mobile_protocol_revision": true, "min_drive_protocol_revision": true,
	}

	recordRaw := func(family problemRouteFamily, raw []byte, requiredExts ...string) {
		var obj map[string]any
		if err := json.Unmarshal(raw, &obj); err != nil {
			t.Fatalf("unmarshal Problem JSON (%s): %v (raw=%q)", family, err, string(raw))
		}
		status, ok := jsonNumberAsInt(obj["status"])
		if !ok || status < 400 {
			t.Fatalf("invalid Problem status in %s: %v", family, obj["status"])
		}
		code, _ := obj["code"].(string)
		if code == "" {
			t.Fatalf("missing Problem code in %s: %s", family, string(raw))
		}
		if catalog[family][status] == nil {
			catalog[family][status] = make(map[string]problemSpec)
		}
		spec := catalog[family][status][code]
		spec.Status = status
		spec.Code = code
		if spec.Extensions == nil {
			spec.Extensions = make(map[string]string)
		}
		if spec.RequiredExtensions == nil {
			spec.RequiredExtensions = make(map[string]bool)
		}
		for k, v := range obj {
			if standardKeys[k] {
				continue
			}
			switch v.(type) {
			case string:
				spec.Extensions[k] = "string"
			case float64:
				spec.Extensions[k] = "integer"
			case bool:
				spec.Extensions[k] = "boolean"
			default:
				spec.Extensions[k] = "any"
			}
		}
		for _, reqExt := range requiredExts {
			spec.RequiredExtensions[reqExt] = true
		}
		catalog[family][status][code] = spec
	}

	record := func(family problemRouteFamily, p *Problem, requiredExts ...string) {
		if p == nil {
			t.Fatalf("expected non-nil Problem for family %s", family)
		}
		raw, err := json.Marshal(p)
		if err != nil {
			t.Fatalf("marshal Problem (%s %d %s): %v", family, p.Status, p.Code, err)
		}
		recordRaw(family, raw, requiredExts...)
	}

	ctx := context.Background()
	deps := Dependencies{}
	sampleTime := time.Date(2026, 12, 1, 12, 0, 0, 0, time.UTC)

	// 1. Real mapDriveError outputs.
	// MutationConflict (412 version_conflict with item_id/current_etag) is emitted
	// strictly by Drive structural mutation routes, NOT upload/tus routes.
	record(routeFamilyDrive, problemFromError(mapDriveError(ctx, deps, &drive.MutationConflict{
		ItemID:       "itm_sample",
		Name:         "sample.txt",
		ExpectedETag: `"v1:old"`,
		CurrentETag:  `"v1:new"`,
		ModifiedAt:   sampleTime,
	})))

	sharedDriveErrs := []error{
		authctx.ErrUnauthenticated,
		drive.ErrReadOnly,
		drive.ErrInvalidRecursiveOptions,
		drive.ErrInvalidView,
		drive.ErrInvalidTrashFolder,
		drive.ErrInvalidSearch,
		drive.ErrInvalidTag,
		drive.ErrTooManyTags,
		drive.ErrNoteFolderMarkdown,
		drive.ErrPartialMutation,
		&drive.TransferNameError{Path: "a.txt", Cause: drive.ErrNameTaken},
		&drive.TransferNameError{Path: "a?.txt", Cause: drive.ErrInvalidName},
		drive.ErrInvalidName,
		drive.ErrNotFolder,
		drive.ErrInvalidSelection,
		drive.ErrInvalidDestination,
		drive.ErrStorageBusy,
		drive.ErrProtectedNotes,
		drive.ErrNameTaken,
		drive.ErrDestinationChanged,
		drive.ErrSourceChanged,
		drive.ErrTrashItemMissing,
		drive.ErrNotFound,
		drive.ErrUnsafePath,
		drive.ErrIndexing,
		drive.ErrUnavailable,
		drive.ErrInvalidRecursiveCursor,
		pagination.ErrInvalidCursor,
		pagination.ErrInvalidLimit,
		errors.New("unexpected backend error"),
	}
	for _, err := range sharedDriveErrs {
		p := problemFromError(mapDriveError(ctx, deps, err))
		record(routeFamilyDrive, p)
		record(routeFamilyUpload, p)
		record(routeFamilyTUS, p)
	}

	// Precondition validation errors emitted by drive_preconditions.go.
	record(routeFamilyDrive, validateExpectedWriteETags(ctx, []string{"itm_1"}, map[string]string{"itm_other": `"v1:a"`}))
	record(routeFamilyDrive, validateExpectedWriteETags(ctx, []string{"itm_1"}, map[string]string{"itm_1": "weak"}))

	// 2. Real uploadProblem outputs (simple upload + tus fallback).
	uploadErrs := []error{
		&drive.UploadConflict{Stale: false, Name: "dup.txt", ETag: `"v1:dup"`, ModifiedAt: sampleTime},
		&drive.UploadConflict{Stale: true, Name: "stale.txt", ETag: `"v1:new"`, ModifiedAt: sampleTime},
		&http.MaxBytesError{Limit: 1024},
		io.ErrUnexpectedEOF,
	}
	for _, err := range uploadErrs {
		p := uploadProblem(ctx, deps, err)
		record(routeFamilyUpload, p)
		record(routeFamilyTUS, p)
	}

	// 3. Real tusProblem outputs + checkTUSVersion output from drive_tus.go.
	record(routeFamilyTUS, tusProblem(ctx, deps, &drive.UploadOffsetMismatchError{Offset: 64}), "upload_offset")
	record(routeFamilyTUS, tusProblem(ctx, deps, drive.ErrUploadLengthExceeded))
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodPost, tusUploadsPath, nil)
	if ok := checkTUSVersion(rec, req, true); ok {
		t.Fatal("checkTUSVersion unexpectedly succeeded without Tus-Resumable header")
	}
	recordRaw(routeFamilyTUS, rec.Body.Bytes())

	// 4. Real mapSharesError outputs (POST /api/v1/drive/trash/impact + /api/v1/shares).
	record(routeFamilyShares, mapSharesError(ctx, deps, &shares.RateLimitedError{RetryAfter: 5 * time.Second}), "retry_after_seconds")
	sharesErrs := []error{
		authctx.ErrUnauthenticated,
		auth.ErrStepUpRequired,
		shares.ErrSharingPaused,
		shares.ErrNotFound,
		shares.ErrLocked,
		shares.ErrUnavailable,
		shares.ErrPasswordCopyUnavailable,
		shares.ErrShareExpired,
		shares.ErrShareRevoked,
		shares.ErrUnsupportedTarget,
		shares.ErrValidation,
		drive.ErrInvalidSelection,
		pagination.ErrInvalidCursor,
		errors.New("unexpected shares error"),
	}
	for _, err := range sharesErrs {
		record(routeFamilyShares, mapSharesError(ctx, deps, err))
	}

	// 5. Real mounted HTTP handlers via NewRouter for inline tus/upload/jobs/shares/auth
	// validation errors (so no error codes are hand-copied from source).
	cfg := &config.Config{PublicURL: "http://127.0.0.1:8080"}
	authedPrincipal := &authctx.Principal{
		UserID:      "usr_contract",
		WorkspaceID: "ws_contract",
		AuthKind:    authctx.AuthKindOAuthBearer,
		Scopes:      []string{auth.ScopeRead, auth.ScopeWrite},
	}
	readOnlyPrincipal := &authctx.Principal{
		UserID:      "usr_contract",
		WorkspaceID: "ws_contract",
		AuthKind:    authctx.AuthKindOAuthBearer,
		Scopes:      []string{auth.ScopeRead},
	}
	authedRouter, err := NewRouter(Dependencies{
		Config:        func() *config.Config { return cfg },
		Authenticator: func() authctx.Authenticator { return contractStubAuthenticator{principal: authedPrincipal} },
		Drive:         func() *drive.Service { return &drive.Service{} },
		Auth:          func() *auth.Service { return &auth.Service{} },
	})
	if err != nil {
		t.Fatalf("NewRouter(authed): %v", err)
	}
	unauthedRouter, err := NewRouter(Dependencies{
		Config:        func() *config.Config { return cfg },
		Authenticator: func() authctx.Authenticator { return contractStubAuthenticator{principal: nil} },
	})
	if err != nil {
		t.Fatalf("NewRouter(unauthed): %v", err)
	}
	readOnlyRouter, err := NewRouter(Dependencies{
		Config:        func() *config.Config { return cfg },
		Authenticator: func() authctx.Authenticator { return contractStubAuthenticator{principal: readOnlyPrincipal} },
	})
	if err != nil {
		t.Fatalf("NewRouter(readOnly): %v", err)
	}

	probeHandler := func(rtr *Router, family problemRouteFamily, method, target string, headers map[string]string, body string) {
		var bodyReader io.Reader
		if body != "" {
			bodyReader = strings.NewReader(body)
		}
		req := httptest.NewRequest(method, target, bodyReader)
		req.RemoteAddr = "127.0.0.1:12345"
		for k, val := range headers {
			req.Header.Set(k, val)
		}
		rr := httptest.NewRecorder()
		rtr.Handler.ServeHTTP(rr, req)
		if rr.Code < 400 {
			t.Fatalf("probe %s %s returned %d, want >= 400", method, target, rr.Code)
		}
		recordRaw(family, rr.Body.Bytes())
	}

	// Real inline tus validation errors from drive_tus.go.
	probeHandler(authedRouter, routeFamilyTUS, http.MethodPost, tusUploadsPath, map[string]string{
		"Tus-Resumable": "1.0.0",
	}, "") // invalid_upload_length
	probeHandler(authedRouter, routeFamilyTUS, http.MethodPost, tusUploadsPath, map[string]string{
		"Tus-Resumable":   "1.0.0",
		"Upload-Length":   "10",
		"Upload-Metadata": "filename !!!invalid-base64!!!",
	}, "") // invalid_upload_metadata (400)
	probeHandler(authedRouter, routeFamilyTUS, http.MethodPost, tusUploadsPath, map[string]string{
		"Tus-Resumable":   "1.0.0",
		"Upload-Length":   "10",
		"Upload-Metadata": "parent_id aXRtXzE=",
	}, "") // invalid_upload_metadata (422)
	probeHandler(authedRouter, routeFamilyTUS, http.MethodPost, tusUploadsPath, map[string]string{
		"Tus-Resumable":   "1.0.0",
		"Upload-Length":   "10",
		"Upload-Metadata": "filename YS50eHQ=,collision bogus",
	}, "") // invalid_collision_policy
	probeHandler(authedRouter, routeFamilyTUS, http.MethodPost, tusUploadsPath, map[string]string{
		"Tus-Resumable":   "1.0.0",
		"Upload-Length":   "10",
		"Upload-Metadata": "filename YS50eHQ=,collision replace",
	}, "") // if_match_required
	probeHandler(authedRouter, routeFamilyTUS, http.MethodPost, tusUploadsPath, map[string]string{
		"Tus-Resumable":   "1.0.0",
		"Upload-Length":   "10",
		"Upload-Metadata": "filename YS50eHQ=,collision replace",
		"If-Match":        "weak",
	}, "") // invalid_if_match
	probeHandler(authedRouter, routeFamilyTUS, http.MethodPost, tusUploadsPath, map[string]string{
		"Tus-Resumable":   "1.0.0",
		"Upload-Length":   "10",
		"Upload-Metadata": "filename YS50eHQ=",
		"Idempotency-Key": "not-a-uuid",
	}, "") // invalid_idempotency_key
	probeHandler(authedRouter, routeFamilyTUS, http.MethodPatch, tusUploadsPath+"/upl_1", map[string]string{
		"Tus-Resumable": "1.0.0",
		"Content-Type":  "text/plain",
	}, "abc") // unsupported_media_type
	probeHandler(authedRouter, routeFamilyTUS, http.MethodPatch, tusUploadsPath+"/upl_1", map[string]string{
		"Tus-Resumable": "1.0.0",
		"Content-Type":  tusPatchContentType,
	}, "abc") // invalid_upload_offset

	// Real inline simple-upload validation errors from drive_upload.go.
	probeHandler(authedRouter, routeFamilyUpload, http.MethodPost, driveUploadPath, nil, "abc") // invalid_upload_destination
	probeHandler(authedRouter, routeFamilyUpload, http.MethodPost, driveUploadPath+"?name=a.txt&collision=bogus", nil, "abc")
	probeHandler(authedRouter, routeFamilyUpload, http.MethodPost, driveUploadPath+"?name=a.txt&collision=replace", nil, "abc")
	probeHandler(authedRouter, routeFamilyUpload, http.MethodPost, driveUploadPath+"?name=a.txt&collision=replace", map[string]string{"If-Match": "weak"}, "abc")
	probeHandler(authedRouter, routeFamilyUpload, http.MethodPost, driveUploadPath+"?name=a.txt", map[string]string{"Idempotency-Key": "not-a-uuid"}, "abc")
	probeHandler(authedRouter, routeFamilyUpload, http.MethodPost, driveUploadPath+"?name=a.txt", map[string]string{"Content-Type": "text/plain"}, "abc")

	// Real middleware & route-unavailable responses from router.go / auth.go / drive_preconditions.go / shares.go.
	probeHandler(authedRouter, routeFamilyDrive, http.MethodPatch, driveItemsPath+"/itm_1", map[string]string{
		"Content-Type":    "application/json",
		"Idempotency-Key": "not-a-uuid",
	}, `{"name":"x.txt"}`) // invalid_idempotency_key on Drive
	probeHandler(authedRouter, routeFamilyShares, http.MethodPost, driveTrashImpactURL, map[string]string{
		"Content-Type": "application/json",
	}, `{"item_ids":["itm_1"]}`) // 503 service_unavailable from sharesRequest
	probeHandler(authedRouter, routeFamilyJobs, http.MethodGet, "/api/v1/jobs/job_1", nil, "") // 503 service_unavailable from getJob

	// Real auth middleware 401 unauthenticated and 403 insufficient_scope on every family.
	for _, probe := range []struct {
		family problemRouteFamily
		method string
		path   string
	}{
		{routeFamilyDrive, http.MethodPatch, driveItemsPath + "/itm_1"},
		{routeFamilyUpload, http.MethodPost, driveUploadPath + "?name=a.txt"},
		{routeFamilyTUS, http.MethodPost, tusUploadsPath},
		{routeFamilyShares, http.MethodPost, driveTrashImpactURL},
		{routeFamilyJobs, http.MethodGet, "/api/v1/jobs/job_1"},
	} {
		probeHandler(unauthedRouter, probe.family, probe.method, probe.path, nil, "")
		if probe.method != http.MethodGet {
			probeHandler(readOnlyRouter, probe.family, probe.method, probe.path, nil, "")
		}
	}

	// GET /api/v1/jobs/{id} 404 not_found, 403 insufficient_scope, 500 internal_error from router.go.
	record(routeFamilyJobs, NewProblem(http.StatusNotFound, "not_found", "job not found"))
	record(routeFamilyJobs, NewProblem(http.StatusForbidden, "insufficient_scope", "this OAuth token may only inspect Drive jobs"))
	record(routeFamilyJobs, NewProblem(http.StatusInternalServerError, "internal_error", "failed to load job"))

	// Idempotency replay conflict (409 idempotency_conflict) emitted by httpx.IdempotencyEngine.
	for _, family := range []problemRouteFamily{routeFamilyDrive, routeFamilyUpload, routeFamilyTUS, routeFamilyShares} {
		record(family, NewProblem(http.StatusConflict, "idempotency_conflict", "Idempotency-Key was already used with a different request."))
	}

	return catalog
}

func (v *driveContractValidator) validateVectorBytes(filenameStem string, rawBytes []byte) error {
	var rawDoc any
	if err := json.Unmarshal(rawBytes, &rawDoc); err != nil {
		return fmt.Errorf("invalid JSON: %w", err)
	}
	if err := v.schema.Validate(rawDoc); err != nil {
		return fmt.Errorf("Draft 2020-12 schema validation failed: %w", err)
	}

	var vec driveContractVector
	if err := json.Unmarshal(rawBytes, &vec); err != nil {
		return fmt.Errorf("decode typed vector: %w", err)
	}
	if filenameStem != "" && vec.Metadata.ID != filenameStem {
		return fmt.Errorf("metadata.id %q does not match filename stem %q", vec.Metadata.ID, filenameStem)
	}
	if vec.Metadata.UploadLimits != nil && vec.Metadata.UploadLimits.TUSChunkSizeBytes != nil && vec.Metadata.Tier != "tus_wire" {
		return fmt.Errorf("upload_limits.tus_chunk_size_bytes is only permitted in tier tus_wire, got %q", vec.Metadata.Tier)
	}
	for _, capName := range vec.Metadata.Capabilities {
		if _, ok := v.capabilities[capName]; !ok {
			return fmt.Errorf("metadata.capabilities contains unknown server capability %q", capName)
		}
	}

	// Validate remote_items uniqueness & content/hash/size consistency.
	knownServerIDs := make(map[string]struct{}, len(vec.InitialState.RemoteItems))
	for _, ri := range vec.InitialState.RemoteItems {
		if _, dup := knownServerIDs[ri.ID]; dup {
			return fmt.Errorf("duplicate initial_state.remote_items id %q", ri.ID)
		}
		knownServerIDs[ri.ID] = struct{}{}
		if ri.ContentUTF8 != nil || ri.ContentBase64 != nil {
			content, err := decodeContractContent(ri.ContentUTF8, ri.ContentBase64)
			if err != nil {
				return fmt.Errorf("initial_state.remote_items[%q]: %w", ri.ID, err)
			}
			if ri.SizeBytes != nil && *ri.SizeBytes != int64(len(content)) {
				return fmt.Errorf("initial_state.remote_items[%q] size_bytes = %d, want %d", ri.ID, *ri.SizeBytes, len(content))
			}
			if ri.ContentSHA256 != "" {
				sum := sha256.Sum256(content)
				want := hex.EncodeToString(sum[:])
				if ri.ContentSHA256 != want {
					return fmt.Errorf("initial_state.remote_items[%q] content_sha256 = %q, want %q", ri.ID, ri.ContentSHA256, want)
				}
			}
		}
	}
	for _, ri := range vec.InitialState.RemoteItems {
		if ri.ParentID != nil && *ri.ParentID != "" {
			if _, ok := knownServerIDs[*ri.ParentID]; !ok {
				return fmt.Errorf("initial_state.remote_items[%q] references unknown parent_id %q", ri.ID, *ri.ParentID)
			}
		}
	}

	// Validate staged files & SHA-256 digests.
	stagedRefs := make(map[string]struct{}, len(vec.InitialState.StagedFiles))
	for _, sf := range vec.InitialState.StagedFiles {
		if _, dup := stagedRefs[sf.Ref]; dup {
			return fmt.Errorf("duplicate staged_files ref %q", sf.Ref)
		}
		stagedRefs[sf.Ref] = struct{}{}
		content, err := decodeContractContent(sf.ContentUTF8, sf.ContentBase64)
		if err != nil {
			return fmt.Errorf("staged_files[%q]: %w", sf.Ref, err)
		}
		if sf.ContentSHA256 != "" {
			sum := sha256.Sum256(content)
			want := hex.EncodeToString(sum[:])
			if sf.ContentSHA256 != want {
				return fmt.Errorf("staged_files[%q] content_sha256 = %q, want %q", sf.Ref, sf.ContentSHA256, want)
			}
		}
	}

	// Collect all known temporary logical IDs and bound server IDs.
	knownTempIDs := make(map[string]struct{})
	bindings := vec.ScriptedServer.Bindings
	for tmpID, srvID := range bindings {
		knownTempIDs[tmpID] = struct{}{}
		knownServerIDs[srvID] = struct{}{}
	}
	for _, ch := range vec.InitialState.PendingChanges {
		if strings.HasPrefix(ch.ItemID, "tmp_") && (ch.Op == "create_folder" || ch.Op == "create_file") {
			knownTempIDs[ch.ItemID] = struct{}{}
		}
	}

	// Validate all {{...}} template placeholders resolve against scripted_server.bindings.
	if err := verifyTemplates(rawDoc, bindings, "$"); err != nil {
		return err
	}

	// Validate scripted stubs against OpenAPI + real Go error mappers, and harvest
	// server item IDs returned in stub responses (for example conflict copy IDs).
	stubIDs := make(map[string]struct{}, len(vec.ScriptedServer.Stubs))
	for _, stub := range vec.ScriptedServer.Stubs {
		if _, dup := stubIDs[stub.ID]; dup {
			return fmt.Errorf("duplicate scripted_server stub id %q", stub.ID)
		}
		stubIDs[stub.ID] = struct{}{}
	}
	for _, stub := range vec.ScriptedServer.Stubs {
		if stub.AfterStub != "" {
			if stub.AfterStub == stub.ID {
				return fmt.Errorf("stub %q cannot reference itself in after_stub", stub.ID)
			}
			if _, ok := stubIDs[stub.AfterStub]; !ok {
				return fmt.Errorf("stub %q after_stub references unknown stub id %q", stub.ID, stub.AfterStub)
			}
		}
		if err := v.validateStub(stub, bindings); err != nil {
			return fmt.Errorf("stub %q: %w", stub.ID, err)
		}
		if stub.Respond != nil && stub.Respond.BodyJSON != nil {
			collectServerIDsFromJSON(substituteTemplates(stub.Respond.BodyJSON, bindings), knownServerIDs)
		}
	}

	// Validate observational_defaults against OpenAPI Item / S3JobActivity schemas.
	if defaults := vec.ScriptedServer.ObservationalDefaults; defaults != nil {
		for i, item := range defaults.Items {
			resolvedItem := substituteTemplates(item, bindings)
			if err := v.validateAgainstOpenAPIComponent("Item", resolvedItem); err != nil {
				return fmt.Errorf("observational_defaults.items[%d]: %w", i, err)
			}
			collectServerIDsFromJSON(resolvedItem, knownServerIDs)
		}
		for i, job := range defaults.DriveJobs {
			resolvedJob := substituteTemplates(job, bindings)
			if err := v.validateAgainstOpenAPIComponent("S3JobActivity", resolvedJob); err != nil {
				return fmt.Errorf("observational_defaults.drive_jobs[%d]: %w", i, err)
			}
		}
	}

	isKnownItemOrTemp := func(id string) bool {
		if strings.HasPrefix(id, "tmp_") {
			_, ok := knownTempIDs[id]
			return ok
		}
		_, ok := knownServerIDs[id]
		return ok
	}

	// Validate pending changes references & uniqueness.
	changeIDs := make(map[string]struct{}, len(vec.InitialState.PendingChanges))
	for _, ch := range vec.InitialState.PendingChanges {
		if _, dup := changeIDs[ch.ID]; dup {
			return fmt.Errorf("duplicate pending_changes id %q", ch.ID)
		}
		changeIDs[ch.ID] = struct{}{}
		if !isKnownItemOrTemp(ch.ItemID) {
			return fmt.Errorf("pending_changes[%q] references unknown item_id %q", ch.ID, ch.ItemID)
		}
		if ch.ParentID != nil && *ch.ParentID != "" && !isKnownItemOrTemp(*ch.ParentID) {
			return fmt.Errorf("pending_changes[%q] references unknown parent_id %q", ch.ID, *ch.ParentID)
		}
		if ch.DestinationParentID != nil && *ch.DestinationParentID != "" && !isKnownItemOrTemp(*ch.DestinationParentID) {
			return fmt.Errorf("pending_changes[%q] references unknown destination_parent_id %q", ch.ID, *ch.DestinationParentID)
		}
		if ch.StagedFileRef != "" {
			if _, ok := stagedRefs[ch.StagedFileRef]; !ok {
				return fmt.Errorf("pending_changes[%q] references unknown staged_file_ref %q", ch.ID, ch.StagedFileRef)
			}
		}
		if ch.IdempotencyKey != "" && !driveContractUUIDRe.MatchString(ch.IdempotencyKey) {
			return fmt.Errorf("pending_changes[%q] invalid idempotency_key %q", ch.ID, ch.IdempotencyKey)
		}
	}

	// Validate job_transitions against GET /api/v1/jobs/{id} OpenAPI, real job kinds, and real error catalog.
	jobIDs := make(map[string]struct{}, len(vec.ScriptedServer.JobTransitions))
	for _, jt := range vec.ScriptedServer.JobTransitions {
		if _, dup := jobIDs[jt.JobID]; dup {
			return fmt.Errorf("duplicate job_transitions job_id %q", jt.JobID)
		}
		jobIDs[jt.JobID] = struct{}{}
		if err := v.validateJobTransition(jt); err != nil {
			return fmt.Errorf("job_transition %q: %w", jt.JobID, err)
		}
	}

	// Validate actions & phase expectations.
	for i, act := range vec.Actions {
		if act.ItemID != "" && !isKnownItemOrTemp(act.ItemID) {
			return fmt.Errorf("actions[%d] references unknown item_id %q", i, act.ItemID)
		}
		for _, capName := range act.Capabilities {
			if _, ok := v.capabilities[capName]; !ok {
				return fmt.Errorf("actions[%d].capabilities contains unknown server capability %q", i, capName)
			}
		}
		if act.Expect != nil {
			if err := v.validateExpectedRefs(*act.Expect, bindings, stubIDs, changeIDs, knownServerIDs, knownTempIDs); err != nil {
				return fmt.Errorf("actions[%d].expect: %w", i, err)
			}
		}
	}

	// Validate top-level expected references.
	if err := v.validateExpectedRefs(vec.Expected, bindings, stubIDs, changeIDs, knownServerIDs, knownTempIDs); err != nil {
		return fmt.Errorf("expected: %w", err)
	}

	return nil
}

func decodeContractContent(utf8Str, b64Str *string) ([]byte, error) {
	switch {
	case utf8Str != nil && b64Str != nil:
		return nil, errors.New("sets both content_utf8 and content_base64")
	case utf8Str != nil:
		return []byte(*utf8Str), nil
	case b64Str != nil:
		decoded, err := base64.StdEncoding.DecodeString(*b64Str)
		if err != nil {
			return nil, fmt.Errorf("invalid content_base64: %w", err)
		}
		return decoded, nil
	default:
		return nil, errors.New("must set content_utf8 or content_base64")
	}
}

func collectServerIDsFromJSON(node any, dest map[string]struct{}) {
	switch x := node.(type) {
	case map[string]any:
		if idStr, ok := x["id"].(string); ok && strings.HasPrefix(idStr, "itm_") {
			dest[idStr] = struct{}{}
		}
		for _, val := range x {
			collectServerIDsFromJSON(val, dest)
		}
	case []any:
		for _, item := range x {
			collectServerIDsFromJSON(item, dest)
		}
	}
}

func verifyTemplates(node any, bindings map[string]string, path string) error {
	switch x := node.(type) {
	case string:
		for _, m := range driveContractTemplateRe.FindAllStringSubmatch(x, -1) {
			key := m[1]
			if _, ok := bindings[key]; !ok {
				return fmt.Errorf("unresolved template binding {{%s}} at %s", key, path)
			}
		}
	case []any:
		for i, item := range x {
			if err := verifyTemplates(item, bindings, fmt.Sprintf("%s[%d]", path, i)); err != nil {
				return err
			}
		}
	case map[string]any:
		for k, v := range x {
			if err := verifyTemplates(k, bindings, path+".<key:"+k+">"); err != nil {
				return err
			}
			if err := verifyTemplates(v, bindings, path+"."+k); err != nil {
				return err
			}
		}
	}
	return nil
}

func substituteTemplates(node any, bindings map[string]string) any {
	switch x := node.(type) {
	case string:
		return driveContractTemplateRe.ReplaceAllStringFunc(x, func(match string) string {
			sub := driveContractTemplateRe.FindStringSubmatch(match)
			if len(sub) == 2 {
				if val, ok := bindings[sub[1]]; ok {
					return val
				}
			}
			return match
		})
	case []any:
		out := make([]any, len(x))
		for i, item := range x {
			out[i] = substituteTemplates(item, bindings)
		}
		return out
	case map[string]any:
		out := make(map[string]any, len(x))
		for k, v := range x {
			nk := substituteTemplates(k, bindings).(string)
			out[nk] = substituteTemplates(v, bindings)
		}
		return out
	default:
		return node
	}
}

func (v *driveContractValidator) matchOpenAPIOperation(method, rawPath string) (string, openAPIOperation, error) {
	methodLower := strings.ToLower(method)
	cleanPath := rawPath
	if idx := strings.IndexByte(cleanPath, '?'); idx >= 0 {
		cleanPath = cleanPath[:idx]
	}

	// Exact static path match takes priority over templated paths (e.g., /items/folders before /items/{id}).
	if ops, ok := v.openapi.Paths[cleanPath]; ok {
		op, ok := ops[methodLower]
		if !ok {
			return "", openAPIOperation{}, fmt.Errorf("method %s is not registered in api/openapi.json for %s", method, cleanPath)
		}
		return cleanPath, op, nil
	}

	reqSegs := strings.Split(strings.Trim(cleanPath, "/"), "/")
	var matchedTemplate string
	var matchedOps map[string]openAPIOperation
	for tmpl, ops := range v.openapi.Paths {
		tmplSegs := strings.Split(strings.Trim(tmpl, "/"), "/")
		if len(tmplSegs) != len(reqSegs) {
			continue
		}
		ok := true
		for i := range tmplSegs {
			if strings.HasPrefix(tmplSegs[i], "{") && strings.HasSuffix(tmplSegs[i], "}") {
				if reqSegs[i] == "" {
					ok = false
					break
				}
				continue
			}
			if tmplSegs[i] != reqSegs[i] {
				ok = false
				break
			}
		}
		if ok {
			matchedTemplate = tmpl
			matchedOps = ops
			break
		}
	}
	if matchedOps == nil {
		return "", openAPIOperation{}, fmt.Errorf("route %s %s does not exist in api/openapi.json", method, cleanPath)
	}
	op, ok := matchedOps[methodLower]
	if !ok {
		return "", openAPIOperation{}, fmt.Errorf("method %s is not registered in api/openapi.json for %s (matched %s)", method, cleanPath, matchedTemplate)
	}
	return matchedTemplate, op, nil
}

func routeFamilyForTemplate(tmpl string) problemRouteFamily {
	switch {
	case tmpl == "/api/v1/uploads" || strings.HasPrefix(tmpl, "/api/v1/uploads/"):
		return routeFamilyTUS
	case tmpl == "/api/v1/drive/items/upload":
		return routeFamilyUpload
	case tmpl == "/api/v1/drive/trash/impact" || tmpl == "/api/v1/shares" || strings.HasPrefix(tmpl, "/api/v1/shares/"):
		return routeFamilyShares
	case tmpl == "/api/v1/jobs/{id}":
		return routeFamilyJobs
	default:
		return routeFamilyDrive
	}
}

func (v *driveContractValidator) validateStub(stub driveContractStub, bindings map[string]string) error {
	resolvedPath := substituteTemplates(stub.When.Path, bindings).(string)
	tmpl, op, err := v.matchOpenAPIOperation(stub.When.Method, resolvedPath)
	if err != nil {
		return err
	}

	// Validate query parameter names & values against OpenAPI operation parameters.
	if len(stub.When.Query) > 0 {
		allowedQuery := make(map[string]openAPIParameter)
		for _, p := range op.Parameters {
			if p.In == "query" {
				allowedQuery[p.Name] = p
			}
		}
		for qk, qv := range stub.When.Query {
			param, ok := allowedQuery[qk]
			if !ok {
				return fmt.Errorf("when.query parameter %q is not declared in api/openapi.json for %s %s", qk, stub.When.Method, tmpl)
			}
			resolvedVal := substituteTemplates(qv, bindings).(string)
			if err := validateQueryParamValue(qk, resolvedVal, param.Schema); err != nil {
				return fmt.Errorf("when.query[%q] for %s %s: %w", qk, stub.When.Method, tmpl, err)
			}
		}
	}

	// Validate when.headers names against OpenAPI header parameters + standard HTTP headers.
	if len(stub.When.Headers) > 0 {
		allowedReqHeaders := map[string]bool{
			"accept": true, "authorization": true, "content-type": true,
			"if-match": true, "if-none-match": true, "if-range": true, "range": true,
			"x-outpost-mobile-protocol": true, "x-outpost-drive-protocol": true,
		}
		for _, p := range op.Parameters {
			if p.In == "header" {
				allowedReqHeaders[strings.ToLower(p.Name)] = true
			}
		}
		for hk := range stub.When.Headers {
			if !allowedReqHeaders[strings.ToLower(hk)] {
				return fmt.Errorf("when.headers contains unrecognized request header %q for %s %s", hk, stub.When.Method, tmpl)
			}
		}
	}

	// Validate tus-specific request matchers.
	if len(stub.When.TUSMetadata) > 0 {
		if stub.When.Method != http.MethodPost || tmpl != tusUploadsPath {
			return fmt.Errorf("when.tus_metadata is only valid on POST %s, got %s %s", tusUploadsPath, stub.When.Method, tmpl)
		}
		for k, val := range stub.When.TUSMetadata {
			switch k {
			case "filename", "parent_id":
				// valid Upload-Metadata keys parsed by drive_tus.go
			case "collision":
				if val != "" && val != "keep_both" && val != "replace" {
					return fmt.Errorf("when.tus_metadata.collision = %q, want keep_both or replace", val)
				}
			default:
				return fmt.Errorf("when.tus_metadata contains unknown key %q (valid: filename, parent_id, collision)", k)
			}
		}
	}
	if stub.When.UploadLength != nil && (stub.When.Method != http.MethodPost || tmpl != tusUploadsPath) {
		return fmt.Errorf("when.upload_length is only valid on POST %s, got %s %s", tusUploadsPath, stub.When.Method, tmpl)
	}
	if stub.When.UploadOffset != nil && (stub.When.Method != http.MethodPatch || tmpl != tusUploadItemPath) {
		return fmt.Errorf("when.upload_offset is only valid on PATCH %s, got %s %s", tusUploadItemPath, stub.When.Method, tmpl)
	}

	// Validate subset when.body_json keys against OpenAPI requestBody schema.
	if len(stub.When.BodyJSON) > 0 {
		if op.RequestBody == nil || op.RequestBody.Content["application/json"].Schema == nil {
			return fmt.Errorf("when.body_json set on %s %s which has no application/json requestBody in api/openapi.json", stub.When.Method, tmpl)
		}
		resolvedReqBody := substituteTemplates(stub.When.BodyJSON, bindings).(map[string]any)
		if err := v.validateSubsetObjectAgainstOpenAPISchema(op.RequestBody.Content["application/json"].Schema, resolvedReqBody); err != nil {
			return fmt.Errorf("when.body_json for %s %s: %w", stub.When.Method, tmpl, err)
		}
	}

	if stub.FaultInjection {
		if stub.NetworkError != "" && stub.Respond != nil {
			return errors.New("fault_injection stub cannot set both network_error and respond")
		}
		if stub.NetworkError == "" && stub.Respond == nil {
			return errors.New("fault_injection stub must set either network_error or respond")
		}
		return nil
	}

	if stub.NetworkError != "" {
		return errors.New("network_error requires fault_injection: true")
	}
	if stub.Respond == nil {
		return errors.New("non-fault_injection stub requires respond")
	}

	resp := stub.Respond
	family := routeFamilyForTemplate(tmpl)
	statusStr := strconv.Itoa(resp.Status)

	// Validate response headers (names + required tus headers on 2xx responses).
	if err := validateResponseHeaders(stub.When.Method, tmpl, op, resp); err != nil {
		return err
	}

	if resp.Status >= 400 {
		return v.validateErrorResponse(stub.When.Method, tmpl, op, family, resp, bindings)
	}

	// 2xx / 3xx response must be declared in OpenAPI.
	oaResp, hasStatus := op.Responses[statusStr]
	if !hasStatus {
		return fmt.Errorf("response status %d is not declared in api/openapi.json for %s %s (mark fault_injection: true for synthetic faults)", resp.Status, stub.When.Method, tmpl)
	}

	jsonMedia, expectsJSON := oaResp.Content["application/json"]
	if expectsJSON && jsonMedia.Schema != nil && resp.Status != http.StatusNoContent {
		if resp.BodyRaw != nil || resp.BodyBase64 != nil {
			return fmt.Errorf("response %d on %s %s expects JSON body_json per api/openapi.json, not body_raw/body_base64 (mark fault_injection: true for malformed bodies)", resp.Status, stub.When.Method, tmpl)
		}
		if resp.BodyJSON == nil {
			return fmt.Errorf("response %d on %s %s requires body_json per api/openapi.json", resp.Status, stub.When.Method, tmpl)
		}
		resolvedBody := substituteTemplates(resp.BodyJSON, bindings)
		if err := v.validateAgainstOpenAPISchema(fmt.Sprintf("%s %s %d", stub.When.Method, tmpl, resp.Status), jsonMedia.Schema, resolvedBody); err != nil {
			return fmt.Errorf("response %d body_json for %s %s: %w", resp.Status, stub.When.Method, tmpl, err)
		}
		return nil
	}

	// No JSON response expected (e.g., 204, HEAD, tus 201, binary download).
	if resp.BodyJSON != nil {
		return fmt.Errorf("response %d on %s %s does not accept body_json in api/openapi.json", resp.Status, stub.When.Method, tmpl)
	}
	_, expectsBinary := oaResp.Content["application/octet-stream"]
	if !expectsBinary && (resp.BodyRaw != nil || resp.BodyBase64 != nil) {
		return fmt.Errorf("response %d on %s %s does not accept raw/binary body in api/openapi.json (mark fault_injection: true for synthetic faults)", resp.Status, stub.When.Method, tmpl)
	}
	return nil
}

func validateQueryParamValue(name, val string, schema map[string]any) error {
	// Special real server constraint: drive_upload.go only allows collision=keep_both|replace.
	if name == "collision" && val != "" && val != "keep_both" && val != "replace" {
		return fmt.Errorf("value %q is invalid; want keep_both or replace", val)
	}
	if len(schema) == 0 {
		return nil
	}
	if enumRaw, ok := schema["enum"].([]any); ok && len(enumRaw) > 0 {
		matched := false
		for _, item := range enumRaw {
			if fmt.Sprint(item) == val {
				matched = true
				break
			}
		}
		if !matched {
			return fmt.Errorf("value %q is not in OpenAPI enum %v", val, enumRaw)
		}
	}
	switch typ, _ := schema["type"].(string); typ {
	case "boolean":
		if val != "true" && val != "false" {
			return fmt.Errorf("value %q is not a valid boolean query parameter", val)
		}
	case "integer":
		n, err := strconv.ParseInt(val, 10, 64)
		if err != nil {
			return fmt.Errorf("value %q is not a valid integer query parameter", val)
		}
		if minVal, ok := schema["minimum"].(float64); ok && float64(n) < minVal {
			return fmt.Errorf("value %d is below OpenAPI minimum %v", n, minVal)
		}
		if maxVal, ok := schema["maximum"].(float64); ok && float64(n) > maxVal {
			return fmt.Errorf("value %d exceeds OpenAPI maximum %v", n, maxVal)
		}
	}
	return nil
}

func validateResponseHeaders(method, tmpl string, op openAPIOperation, resp *driveContractResponse) error {
	allowedHeaders := map[string]bool{
		"cache-control": true, "content-type": true, "etag": true,
		"retry-after": true, "www-authenticate": true,
		"x-content-type-options": true, "x-outpost-latest-seq": true,
	}
	if oaResp, ok := op.Responses[strconv.Itoa(resp.Status)]; ok {
		for h := range oaResp.Headers {
			allowedHeaders[strings.ToLower(h)] = true
		}
	}
	if tmpl == tusUploadsPath || tmpl == tusUploadItemPath {
		for _, h := range []string{"location", "tus-resumable", "tus-version", "tus-extension", "upload-offset", "upload-length", "upload-expires", "etag", "x-outpost-item-id"} {
			allowedHeaders[h] = true
		}
	}
	if resp.Status == http.StatusAccepted {
		allowedHeaders["location"] = true
	}
	if strings.HasSuffix(tmpl, "/download") {
		for _, h := range []string{"content-disposition", "content-range", "accept-ranges", "x-outpost-write-etag"} {
			allowedHeaders[h] = true
		}
	}

	present := make(map[string]string, len(resp.Headers))
	for hk, hv := range resp.Headers {
		lower := strings.ToLower(hk)
		if !allowedHeaders[lower] {
			return fmt.Errorf("respond.headers contains unrecognized response header %q for %s %s (%d)", hk, method, tmpl, resp.Status)
		}
		present[lower] = hv
	}

	// Required tus protocol headers on 2xx responses (per drive_tus.go & drive_tus_openapi.go).
	if resp.Status >= 200 && resp.Status < 300 {
		switch {
		case method == http.MethodPost && tmpl == tusUploadsPath && resp.Status == http.StatusCreated:
			for _, reqHdr := range []string{"location", "tus-resumable"} {
				if strings.TrimSpace(present[reqHdr]) == "" {
					return fmt.Errorf("POST %s 201 response requires header %q", tmpl, reqHdr)
				}
			}
		case method == http.MethodPatch && tmpl == tusUploadItemPath && resp.Status == http.StatusNoContent:
			for _, reqHdr := range []string{"tus-resumable", "upload-offset"} {
				if strings.TrimSpace(present[reqHdr]) == "" {
					return fmt.Errorf("PATCH %s 204 response requires header %q", tmpl, reqHdr)
				}
			}
		case method == http.MethodHead && tmpl == tusUploadItemPath && resp.Status == http.StatusOK:
			for _, reqHdr := range []string{"tus-resumable", "upload-offset", "upload-length"} {
				if strings.TrimSpace(present[reqHdr]) == "" {
					return fmt.Errorf("HEAD %s 200 response requires header %q", tmpl, reqHdr)
				}
			}
		}
	}
	return nil
}

func (v *driveContractValidator) validateErrorResponse(method, tmpl string, op openAPIOperation, family problemRouteFamily, resp *driveContractResponse, bindings map[string]string) error {
	statusStr := strconv.Itoa(resp.Status)
	oaResp, hasExact := op.Responses[statusStr]
	if !hasExact {
		oaResp, hasExact = op.Responses["default"]
	}

	familyProblems := v.problemCache[family]
	statusProblems := familyProblems[resp.Status]

	// Status must either be documented in OpenAPI, or be a real Go middleware/mapper
	// status for this route family (e.g., 401 from humaAuthMiddleware, 429 from mapSharesError).
	if !hasExact && len(statusProblems) == 0 {
		return fmt.Errorf("error status %d is neither declared in api/openapi.json nor emitted by Go error mappers for %s %s (mark fault_injection: true for synthetic faults)", resp.Status, method, tmpl)
	}
	if !hasExact && resp.Status == http.StatusUnauthorized && len(op.Security) == 0 {
		return fmt.Errorf("error status 401 on unauthenticated route %s %s requires fault_injection: true", method, tmpl)
	}

	// HEAD requests never carry a response body.
	if method == http.MethodHead {
		if resp.BodyJSON != nil || resp.BodyRaw != nil || resp.BodyBase64 != nil {
			return fmt.Errorf("HEAD %s error response %d must not include a response body", tmpl, resp.Status)
		}
		return nil
	}

	if resp.BodyRaw != nil || resp.BodyBase64 != nil {
		return fmt.Errorf("error response %d on %s %s must use RFC 9457 body_json (mark fault_injection: true for raw/malformed error bodies)", resp.Status, method, tmpl)
	}
	if resp.BodyJSON == nil {
		return fmt.Errorf("error response %d on %s %s must include RFC 9457 Problem body_json", resp.Status, method, tmpl)
	}

	resolvedBody := substituteTemplates(resp.BodyJSON, bindings)
	obj, ok := resolvedBody.(map[string]any)
	if !ok {
		return fmt.Errorf("error response %d body_json must be a JSON object", resp.Status)
	}

	code, _ := obj["code"].(string)
	if code == "" {
		return fmt.Errorf("error response %d body_json missing string field code", resp.Status)
	}
	spec, ok := statusProblems[code]
	if !ok {
		return fmt.Errorf("error response %d code %q is not emitted by real Go error mappers for %s %s (family %s)", resp.Status, code, method, tmpl, family)
	}

	wantType := "urn:outpost:error:" + code
	if gotType, _ := obj["type"].(string); gotType != wantType {
		return fmt.Errorf("error response %d code %q has type %q, want %q", resp.Status, code, gotType, wantType)
	}
	if gotStatus, ok := jsonNumberAsInt(obj["status"]); !ok || gotStatus != resp.Status {
		return fmt.Errorf("error response body_json.status = %v, want %d", obj["status"], resp.Status)
	}
	if title, _ := obj["title"].(string); strings.TrimSpace(title) == "" {
		return fmt.Errorf("error response %d code %q missing non-empty title", resp.Status, code)
	}

	// Separate real Go Problem extension fields from base Problem fields and validate both.
	baseProblem := make(map[string]any, len(obj))
	standardKeys := map[string]bool{
		"type": true, "title": true, "status": true, "detail": true,
		"request_id": true, "code": true, "errors": true,
		"min_mobile_protocol_revision": true, "min_drive_protocol_revision": true,
	}
	seenExtensions := make(map[string]bool)
	for k, val := range obj {
		if standardKeys[k] {
			baseProblem[k] = val
			continue
		}
		wantExtType, allowed := spec.Extensions[k]
		if !allowed {
			return fmt.Errorf("error response %d code %q contains unknown extension field %q not emitted by Go error mappers for family %s", resp.Status, code, k, family)
		}
		if err := validateJSONValueType(val, wantExtType); err != nil {
			return fmt.Errorf("error response %d code %q extension field %q: %w", resp.Status, code, k, err)
		}
		seenExtensions[k] = true
	}
	for reqExt := range spec.RequiredExtensions {
		if !seenExtensions[reqExt] {
			return fmt.Errorf("error response %d code %q missing always-emitted extension field %q", resp.Status, code, reqExt)
		}
	}

	// Validate base Problem fields against OpenAPI Problem schema.
	problemSchema := map[string]any{"$ref": "#/components/schemas/Problem"}
	if hasExact {
		if pm, ok := oaResp.Content[ProblemContentType]; ok && pm.Schema != nil {
			problemSchema = pm.Schema
		}
	}
	if err := v.validateAgainstOpenAPISchema(fmt.Sprintf("%s %s %d problem", method, tmpl, resp.Status), problemSchema, baseProblem); err != nil {
		return fmt.Errorf("error response %d Problem schema for %s %s: %w", resp.Status, method, tmpl, err)
	}

	return nil
}

func (v *driveContractValidator) validateJobTransition(jt driveContractJobTransition) error {
	const driveS3MutationJobKind = "drive.s3_mutation"
	if jt.Kind != driveS3MutationJobKind || !jobs.IsDriveJobKind(jt.Kind) {
		return fmt.Errorf("kind %q is not a real Drive job kind (want %q)", jt.Kind, driveS3MutationJobKind)
	}
	for i, step := range jt.Steps {
		if step.FaultInjection {
			continue
		}
		if step.HTTPStatus != nil && *step.HTTPStatus >= 400 {
			status := *step.HTTPStatus
			if step.ErrorCode == "" {
				return fmt.Errorf("steps[%d] with http_status %d requires error_code", i, status)
			}
			if _, ok := v.problemCache[routeFamilyJobs][status][step.ErrorCode]; !ok {
				return fmt.Errorf("steps[%d] http_status %d error_code %q is not emitted by GET /api/v1/jobs/{id} (mark fault_injection: true for synthetic faults)", i, status, step.ErrorCode)
			}
			continue
		}
		if step.Status == "" {
			return fmt.Errorf("steps[%d] must set status when http_status is omitted or < 400", i)
		}
		attempts := int64(1)
		if step.Attempts != nil {
			attempts = *step.Attempts
		}
		maxAttempts := int64(3)
		if step.MaxAttempts != nil {
			maxAttempts = *step.MaxAttempts
		}
		sample := map[string]any{
			"id":           jt.JobID,
			"kind":         jt.Kind,
			"status":       step.Status,
			"attempts":     float64(attempts),
			"max_attempts": float64(maxAttempts),
			"run_at":       "2026-12-01T12:00:00Z",
			"created_at":   "2026-12-01T12:00:00Z",
			"updated_at":   "2026-12-01T12:00:00Z",
		}
		if step.LastError != nil {
			sample["last_error"] = *step.LastError
		}
		if step.Progress != nil {
			sample["progress"] = step.Progress
		}
		if err := v.validateAgainstOpenAPIComponent("JobResponseBody", sample); err != nil {
			return fmt.Errorf("steps[%d] JobResponseBody validation: %w", i, err)
		}
	}
	return nil
}

func (v *driveContractValidator) validateAgainstOpenAPIComponent(name string, value any) error {
	return v.validateAgainstOpenAPISchema("component:"+name, map[string]any{"$ref": "#/components/schemas/" + name}, value)
}

func rewriteOpenAPIRefs(node any) any {
	switch x := node.(type) {
	case map[string]any:
		out := make(map[string]any, len(x))
		for k, v := range x {
			if k == "$ref" {
				if refStr, ok := v.(string); ok {
					if name, trimmed := strings.CutPrefix(refStr, "#/components/schemas/"); trimmed {
						out[k] = "#/$defs/" + name
						continue
					}
				}
			}
			out[k] = rewriteOpenAPIRefs(v)
		}
		return out
	case []any:
		out := make([]any, len(x))
		for i, item := range x {
			out[i] = rewriteOpenAPIRefs(item)
		}
		return out
	default:
		return node
	}
}

func collectReferencedDefs(root any, allDefs map[string]any) map[string]any {
	needed := make(map[string]any)
	var visit func(any)
	visit = func(node any) {
		switch x := node.(type) {
		case map[string]any:
			if refStr, ok := x["$ref"].(string); ok {
				if name, trimmed := strings.CutPrefix(refStr, "#/$defs/"); trimmed {
					if _, seen := needed[name]; !seen {
						if def, exists := allDefs[name]; exists {
							needed[name] = def
							visit(def)
						}
					}
				}
			}
			for _, v := range x {
				visit(v)
			}
		case []any:
			for _, item := range x {
				visit(item)
			}
		}
	}
	visit(root)
	return needed
}

func (v *driveContractValidator) validateAgainstOpenAPISchema(cacheKey string, rawSchema map[string]any, value any) error {
	v.schemaMu.RLock()
	resolved, ok := v.schemaCache[cacheKey]
	v.schemaMu.RUnlock()
	if !ok {
		rewritten := rewriteOpenAPIRefs(rawSchema).(map[string]any)
		defs := collectReferencedDefs(rewritten, v.openapiDefs)
		doc := map[string]any{
			"$schema": driveContractDraft202012URI,
		}
		if len(defs) > 0 {
			doc["$defs"] = defs
		}
		for k, val := range rewritten {
			doc[k] = val
		}
		raw, err := json.Marshal(doc)
		if err != nil {
			return fmt.Errorf("marshal OpenAPI schema %s: %w", cacheKey, err)
		}
		var s jsonschema.Schema
		if err := json.Unmarshal(raw, &s); err != nil {
			return fmt.Errorf("unmarshal OpenAPI schema %s: %w", cacheKey, err)
		}
		resolved, err = s.Resolve(nil)
		if err != nil {
			return fmt.Errorf("resolve OpenAPI schema %s: %w", cacheKey, err)
		}
		v.schemaMu.Lock()
		if existing, exists := v.schemaCache[cacheKey]; exists {
			resolved = existing
		} else {
			v.schemaCache[cacheKey] = resolved
		}
		v.schemaMu.Unlock()
	}
	return resolved.Validate(value)
}

func (v *driveContractValidator) validateSubsetObjectAgainstOpenAPISchema(rawSchema map[string]any, subset map[string]any) error {
	resolvedSchema := v.derefOpenAPISchema(rawSchema)
	props, _ := resolvedSchema["properties"].(map[string]any)
	if len(props) == 0 {
		return nil
	}
	for k, val := range subset {
		propSchemaRaw, ok := props[k].(map[string]any)
		if !ok {
			return fmt.Errorf("unknown request field %q not declared in OpenAPI requestBody schema", k)
		}
		if err := v.validateAgainstOpenAPISchema("reqprop:"+k+":"+fmt.Sprintf("%v", propSchemaRaw), propSchemaRaw, val); err != nil {
			return fmt.Errorf("request field %q: %w", k, err)
		}
	}
	return nil
}

func (v *driveContractValidator) derefOpenAPISchema(s map[string]any) map[string]any {
	if ref, ok := s["$ref"].(string); ok {
		if name, trimmed := strings.CutPrefix(ref, "#/components/schemas/"); trimmed {
			if target, exists := v.openapi.Components.Schemas[name]; exists {
				return target
			}
		}
	}
	return s
}

func (v *driveContractValidator) validateExpectedRefs(
	exp driveContractExpected,
	bindings map[string]string,
	stubIDs, changeIDs, knownServerIDs, knownTempIDs map[string]struct{},
) error {
	isKnownItemOrTemp := func(id string) bool {
		if strings.HasPrefix(id, "tmp_") {
			_, ok := knownTempIDs[id]
			return ok
		}
		_, ok := knownServerIDs[id]
		return ok
	}

	for i, edge := range exp.RequestOrder {
		if _, ok := stubIDs[edge.Before]; !ok {
			return fmt.Errorf("request_order[%d].before references unknown stub id %q", i, edge.Before)
		}
		if _, ok := stubIDs[edge.After]; !ok {
			return fmt.Errorf("request_order[%d].after references unknown stub id %q", i, edge.After)
		}
	}
	for i, mc := range exp.MustCall {
		if _, ok := stubIDs[mc.StubID]; !ok {
			return fmt.Errorf("must_call[%d].stub_id references unknown stub id %q", i, mc.StubID)
		}
		if mc.MinCalls != nil && mc.MaxCalls != nil && *mc.MinCalls > *mc.MaxCalls {
			return fmt.Errorf("must_call[%d] has min_calls (%d) > max_calls (%d)", i, *mc.MinCalls, *mc.MaxCalls)
		}
	}
	for i, fc := range exp.MustNotCall {
		resolvedPath := substituteTemplates(fc.Path, bindings).(string)
		if _, _, err := v.matchOpenAPIOperation(fc.Method, resolvedPath); err != nil {
			return fmt.Errorf("must_not_call[%d]: %w", i, err)
		}
	}
	for i, inv := range exp.HeaderInvariants {
		if inv.StubID != "" {
			if _, ok := stubIDs[inv.StubID]; !ok {
				return fmt.Errorf("header_invariants[%d].stub_id references unknown stub id %q", i, inv.StubID)
			}
		}
		if inv.FirstStubID != "" {
			if _, ok := stubIDs[inv.FirstStubID]; !ok {
				return fmt.Errorf("header_invariants[%d].first_stub_id references unknown stub id %q", i, inv.FirstStubID)
			}
		}
		if inv.SecondStubID != "" {
			if _, ok := stubIDs[inv.SecondStubID]; !ok {
				return fmt.Errorf("header_invariants[%d].second_stub_id references unknown stub id %q", i, inv.SecondStubID)
			}
		}
	}
	for i, co := range exp.ChangeOutcomes {
		if _, ok := changeIDs[co.ChangeID]; !ok {
			return fmt.Errorf("change_outcomes[%d].change_id references unknown pending change id %q", i, co.ChangeID)
		}
	}
	for i, c := range exp.Conflicts {
		if !isKnownItemOrTemp(c.ItemID) {
			return fmt.Errorf("conflicts[%d].item_id references unknown id %q", i, c.ItemID)
		}
		for j, childID := range c.StrandedChildren {
			if !isKnownItemOrTemp(childID) {
				return fmt.Errorf("conflicts[%d].stranded_children[%d] references unknown id %q", i, j, childID)
			}
		}
	}
	for i, hold := range exp.ShareLinkHolds {
		if !isKnownItemOrTemp(hold.ItemID) {
			return fmt.Errorf("share_link_holds[%d].item_id references unknown id %q", i, hold.ItemID)
		}
	}
	for i, fi := range exp.FinalItems {
		if fi.LogicalID != "" {
			if _, ok := knownTempIDs[fi.LogicalID]; !ok {
				return fmt.Errorf("final_items[%d].logical_id references unknown temp id %q", i, fi.LogicalID)
			}
			if fi.ServerID != "" {
				if bound, ok := bindings[fi.LogicalID]; ok && bound != fi.ServerID {
					return fmt.Errorf("final_items[%d] logical_id %q server_id = %q, want bound %q", i, fi.LogicalID, fi.ServerID, bound)
				}
			}
		}
		if fi.ServerID != "" {
			if _, ok := knownServerIDs[fi.ServerID]; !ok {
				return fmt.Errorf("final_items[%d].server_id references unknown server id %q", i, fi.ServerID)
			}
		}
		if fi.ParentID != nil && *fi.ParentID != "" {
			if _, ok := knownServerIDs[*fi.ParentID]; !ok {
				return fmt.Errorf("final_items[%d].parent_id references unknown server id %q", i, *fi.ParentID)
			}
		}
		if fi.ConflictCopyOf != "" && !isKnownItemOrTemp(fi.ConflictCopyOf) {
			return fmt.Errorf("final_items[%d].conflict_copy_of references unknown id %q", i, fi.ConflictCopyOf)
		}
		if fi.ContentUTF8 != nil && fi.ContentSHA256 != "" {
			sum := sha256.Sum256([]byte(*fi.ContentUTF8))
			want := hex.EncodeToString(sum[:])
			if fi.ContentSHA256 != want {
				return fmt.Errorf("final_items[%d] content_sha256 = %q, want %q", i, fi.ContentSHA256, want)
			}
		}
	}
	return nil
}

func jsonNumberAsInt(v any) (int, bool) {
	f, ok := v.(float64)
	if !ok || f != float64(int(f)) {
		return 0, false
	}
	return int(f), true
}

func validateJSONValueType(v any, want string) error {
	switch want {
	case "string":
		if _, ok := v.(string); !ok {
			return fmt.Errorf("got %T, want string", v)
		}
	case "integer":
		if _, ok := jsonNumberAsInt(v); !ok {
			return fmt.Errorf("got %T (%v), want integer", v, v)
		}
	case "boolean":
		if _, ok := v.(bool); !ok {
			return fmt.Errorf("got %T, want boolean", v)
		}
	}
	return nil
}

func repoRootFromHTTPAPI(t *testing.T) string {
	t.Helper()
	root, err := filepath.Abs(filepath.Join("..", ".."))
	if err != nil {
		t.Fatalf("resolve repo root: %v", err)
	}
	return root
}

func TestDriveOfflineContractVectors(t *testing.T) {
	t.Parallel()

	repoRoot := repoRootFromHTTPAPI(t)

	// Enforce zero manual manifest.json file.
	manifestPath := filepath.Join(repoRoot, "testdata/drive-offline-contract/manifest.json")
	if _, err := os.Stat(manifestPath); !os.IsNotExist(err) {
		t.Fatalf("manual %s must not exist; vectors are auto-discovered by filename sort", manifestPath)
	}

	validator := newDriveContractValidator(t, repoRoot)

	vectorsDir := filepath.Join(repoRoot, driveContractVectorsRelDir)
	entries, err := os.ReadDir(vectorsDir)
	if err != nil {
		t.Fatalf("read vectors directory %s: %v", vectorsDir, err)
	}
	var files []string
	for _, e := range entries {
		if e.IsDir() || !strings.HasSuffix(e.Name(), ".json") {
			continue
		}
		files = append(files, e.Name())
	}
	slices.Sort(files)
	if len(files) < 25 {
		t.Fatalf("found %d vectors in %s, want at least 25 (01..25)", len(files), vectorsDir)
	}

	seenIDs := make(map[string]string, len(files))
	tierCounts := make(map[string]int, 4)
	for _, name := range files {
		stem := strings.TrimSuffix(name, ".json")
		fullPath := filepath.Join(vectorsDir, name)
		raw, err := os.ReadFile(fullPath)
		if err != nil {
			t.Fatalf("read %s: %v", fullPath, err)
		}
		var metaOnly struct {
			Metadata struct {
				ID   string `json:"id"`
				Tier string `json:"tier"`
			} `json:"metadata"`
		}
		if err := json.Unmarshal(raw, &metaOnly); err == nil {
			if metaOnly.Metadata.ID != "" {
				if prev, dup := seenIDs[metaOnly.Metadata.ID]; dup {
					t.Fatalf("duplicate vector metadata.id %q in %s and %s", metaOnly.Metadata.ID, prev, name)
				}
				seenIDs[metaOnly.Metadata.ID] = name
			}
			if metaOnly.Metadata.Tier != "" {
				tierCounts[metaOnly.Metadata.Tier]++
			}
		}

		t.Run(stem, func(t *testing.T) {
			t.Parallel()
			if err := validator.validateVectorBytes(stem, raw); err != nil {
				t.Fatalf("vector %s failed validation: %v", name, err)
			}
		})
	}
	for tier, minCount := range map[string]int{
		"core_replay":            19,
		"tus_wire":               1,
		"conflict_resolution":    4,
		"mobile_capability_gate": 1,
	} {
		if tierCounts[tier] < minCount {
			t.Fatalf("tier %q has %d vectors, want at least %d", tier, tierCounts[tier], minCount)
		}
	}
}

func TestDriveOfflineContractValidatorRejectsInvalidVectors(t *testing.T) {
	t.Parallel()

	repoRoot := repoRootFromHTTPAPI(t)
	validator := newDriveContractValidator(t, repoRoot)

	baseVector := func() map[string]any {
		return map[string]any{
			"metadata": map[string]any{
				"id":          "99-negative-regression",
				"title":       "Negative regression fixture",
				"description": "Valid baseline mutated by each negative test case.",
				"tier":        "core_replay",
			},
			"initial_state": map[string]any{
				"remote_items": []any{},
				"staged_files": []any{
					map[string]any{
						"ref":          "f1",
						"content_utf8": "hello",
					},
				},
				"pending_changes": []any{
					map[string]any{
						"id":              "chg_1",
						"op":              "create_file",
						"item_id":         "tmp_file_1",
						"name":            "hello.txt",
						"staged_file_ref": "f1",
					},
				},
			},
			"scripted_server": map[string]any{
				"bindings": map[string]any{
					"tmp_file_1": "itm_0195a000000070008000000000000999",
				},
				"stubs": []any{
					map[string]any{
						"id": "upload_1",
						"when": map[string]any{
							"method": "POST",
							"path":   "/api/v1/drive/items/upload",
							"query":  map[string]any{"name": "hello.txt"},
						},
						"respond": map[string]any{
							"status":  201,
							"headers": map[string]any{"ETag": `"v1:1"`},
							"body_json": map[string]any{
								"id":         "{{tmp_file_1}}",
								"name":       "hello.txt",
								"kind":       "file",
								"size_bytes": 5,
								"path":       "hello.txt",
								"write_etag": `"v1:1"`,
								"etag":       `"v1:1"`,
								"starred":    false,
								"hidden":     false,
							},
						},
					},
				},
			},
			"expected": map[string]any{
				"expect_no_conflicts": true,
				"change_outcomes": []any{
					map[string]any{"change_id": "chg_1", "status": "completed"},
				},
			},
		}
	}

	marshal := func(t *testing.T, v any) []byte {
		t.Helper()
		var buf bytes.Buffer
		enc := json.NewEncoder(&buf)
		enc.SetEscapeHTML(false)
		if err := enc.Encode(v); err != nil {
			t.Fatalf("marshal fixture: %v", err)
		}
		return buf.Bytes()
	}

	if err := validator.validateVectorBytes("99-negative-regression", marshal(t, baseVector())); err != nil {
		t.Fatalf("baseline regression fixture unexpectedly failed: %v", err)
	}

	cases := []struct {
		name      string
		stem      string
		mutate    func(doc map[string]any)
		wantError string
	}{
		{
			name: "invalid_schema_unknown_top_level_property",
			stem: "99-negative-regression",
			mutate: func(doc map[string]any) {
				doc["unexpected_section"] = true
			},
			wantError: "Draft 2020-12 schema validation failed",
		},
		{
			name: "invalid_schema_empty_expected",
			stem: "99-negative-regression",
			mutate: func(doc map[string]any) {
				doc["expected"] = map[string]any{}
			},
			wantError: "Draft 2020-12 schema validation failed",
		},
		{
			name: "invalid_schema_must_call_without_count",
			stem: "99-negative-regression",
			mutate: func(doc map[string]any) {
				doc["expected"].(map[string]any)["must_call"] = []any{
					map[string]any{"stub_id": "upload_1"},
				}
			},
			wantError: "Draft 2020-12 schema validation failed",
		},
		{
			name: "invalid_must_call_min_exceeds_max",
			stem: "99-negative-regression",
			mutate: func(doc map[string]any) {
				doc["expected"].(map[string]any)["must_call"] = []any{
					map[string]any{"stub_id": "upload_1", "min_calls": 3, "max_calls": 1},
				}
			},
			wantError: "min_calls (3) > max_calls (1)",
		},
		{
			name: "invalid_schema_tus_chunk_size_outside_tus_wire",
			stem: "99-negative-regression",
			mutate: func(doc map[string]any) {
				meta := doc["metadata"].(map[string]any)
				meta["upload_limits"] = map[string]any{
					"simple_upload_max_bytes": 64,
					"tus_chunk_size_bytes":    32,
				}
			},
			wantError: "schema validation failed",
		},
		{
			name: "invalid_schema_bad_sha256_regex",
			stem: "99-negative-regression",
			mutate: func(doc map[string]any) {
				init := doc["initial_state"].(map[string]any)
				sf := init["staged_files"].([]any)[0].(map[string]any)
				sf["content_sha256"] = "not-a-sha256"
			},
			wantError: "Draft 2020-12 schema validation failed",
		},
		{
			name:      "mismatched_filename_stem_and_id",
			stem:      "98-wrong-stem",
			mutate:    func(_ map[string]any) {},
			wantError: "does not match filename stem",
		},
		{
			name: "unknown_invented_error_code_name_conflict",
			stem: "99-negative-regression",
			mutate: func(doc map[string]any) {
				stub := doc["scripted_server"].(map[string]any)["stubs"].([]any)[0].(map[string]any)
				stub["respond"] = map[string]any{
					"status": 409,
					"body_json": map[string]any{
						"type":   "urn:outpost:error:name_conflict",
						"title":  "Conflict",
						"status": 409,
						"code":   "name_conflict",
						"detail": "Invented error code not emitted by Go.",
					},
				}
			},
			wantError: "not emitted by real Go error mappers",
		},
		{
			name: "unknown_problem_extension_field",
			stem: "99-negative-regression",
			mutate: func(doc map[string]any) {
				stub := doc["scripted_server"].(map[string]any)["stubs"].([]any)[0].(map[string]any)
				stub["respond"] = map[string]any{
					"status": 412,
					"body_json": map[string]any{
						"type":          "urn:outpost:error:version_conflict",
						"title":         "Precondition Failed",
						"status":        412,
						"code":          "version_conflict",
						"existing_name": "hello.txt",
						"invented_ext":  "bogus",
					},
				}
			},
			wantError: "unknown extension field",
		},
		{
			name: "upload_version_conflict_rejects_drive_only_current_etag_extension",
			stem: "99-negative-regression",
			mutate: func(doc map[string]any) {
				stub := doc["scripted_server"].(map[string]any)["stubs"].([]any)[0].(map[string]any)
				stub["respond"] = map[string]any{
					"status": 412,
					"body_json": map[string]any{
						"type":         "urn:outpost:error:version_conflict",
						"title":        "Precondition Failed",
						"status":       412,
						"code":         "version_conflict",
						"current_etag": `"v1:new"`,
					},
				}
			},
			wantError: `unknown extension field "current_etag"`,
		},
		{
			name: "tus_offset_mismatch_requires_upload_offset_extension",
			stem: "99-negative-regression",
			mutate: func(doc map[string]any) {
				stub := doc["scripted_server"].(map[string]any)["stubs"].([]any)[0].(map[string]any)
				stub["when"] = map[string]any{
					"method":        "PATCH",
					"path":          "/api/v1/uploads/upl_1",
					"upload_offset": 0,
				}
				stub["respond"] = map[string]any{
					"status": 409,
					"body_json": map[string]any{
						"type":   "urn:outpost:error:upload_offset_mismatch",
						"title":  "Conflict",
						"status": 409,
						"code":   "upload_offset_mismatch",
					},
				}
			},
			wantError: `missing always-emitted extension field "upload_offset"`,
		},
		{
			name: "unflagged_invalid_openapi_status_405_on_trash_impact",
			stem: "99-negative-regression",
			mutate: func(doc map[string]any) {
				stub := doc["scripted_server"].(map[string]any)["stubs"].([]any)[0].(map[string]any)
				stub["when"] = map[string]any{
					"method":    "POST",
					"path":      "/api/v1/drive/trash/impact",
					"body_json": map[string]any{"item_ids": []any{"itm_1"}},
				}
				stub["respond"] = map[string]any{
					"status": 405,
					"body_json": map[string]any{
						"type":   "urn:outpost:error:method_not_allowed",
						"title":  "Method Not Allowed",
						"status": 405,
						"code":   "method_not_allowed",
					},
				}
			},
			wantError: "fault_injection: true",
		},
		{
			name: "unflagged_missing_required_field_in_openapi_200",
			stem: "99-negative-regression",
			mutate: func(doc map[string]any) {
				stub := doc["scripted_server"].(map[string]any)["stubs"].([]any)[0].(map[string]any)
				stub["when"] = map[string]any{
					"method":    "POST",
					"path":      "/api/v1/drive/trash/impact",
					"body_json": map[string]any{"item_ids": []any{"itm_1"}},
				}
				stub["respond"] = map[string]any{
					"status":    200,
					"body_json": map[string]any{"affected_item_count": 1},
				}
			},
			wantError: "active_share_count",
		},
		{
			name: "fault_injection_still_rejects_unknown_openapi_route",
			stem: "99-negative-regression",
			mutate: func(doc map[string]any) {
				stub := doc["scripted_server"].(map[string]any)["stubs"].([]any)[0].(map[string]any)
				stub["fault_injection"] = true
				stub["when"] = map[string]any{
					"method": "POST",
					"path":   "/api/v1/drive/does-not-exist",
				}
				stub["respond"] = map[string]any{
					"status":   501,
					"body_raw": "not implemented",
				}
			},
			wantError: "does not exist in api/openapi.json",
		},
		{
			name: "misspelled_response_header_rejected",
			stem: "99-negative-regression",
			mutate: func(doc map[string]any) {
				stub := doc["scripted_server"].(map[string]any)["stubs"].([]any)[0].(map[string]any)
				stub["respond"].(map[string]any)["headers"] = map[string]any{"Etagg": `"v1:1"`}
			},
			wantError: `unrecognized response header "Etagg"`,
		},
		{
			name: "unknown_tus_metadata_key_rejected",
			stem: "99-negative-regression",
			mutate: func(doc map[string]any) {
				stub := doc["scripted_server"].(map[string]any)["stubs"].([]any)[0].(map[string]any)
				stub["when"] = map[string]any{
					"method":       "POST",
					"path":         "/api/v1/uploads",
					"tus_metadata": map[string]any{"file_name": "a.txt"},
				}
				stub["respond"] = map[string]any{
					"status":  201,
					"headers": map[string]any{"Location": "/api/v1/uploads/upl_1", "Tus-Resumable": "1.0.0"},
				}
			},
			wantError: `unknown key "file_name"`,
		},
		{
			name: "invalid_query_value_collision_rejected",
			stem: "99-negative-regression",
			mutate: func(doc map[string]any) {
				stub := doc["scripted_server"].(map[string]any)["stubs"].([]any)[0].(map[string]any)
				stub["when"].(map[string]any)["query"] = map[string]any{"name": "hello.txt", "collision": "overwrite"}
			},
			wantError: `want keep_both or replace`,
		},
		{
			name: "unknown_item_id_typo_in_expected_final_items_rejected",
			stem: "99-negative-regression",
			mutate: func(doc map[string]any) {
				doc["expected"].(map[string]any)["final_items"] = []any{
					map[string]any{"server_id": "itm_typo_does_not_exist"},
				}
			},
			wantError: `references unknown server id "itm_typo_does_not_exist"`,
		},
		{
			name: "invalid_job_kind_rejected",
			stem: "99-negative-regression",
			mutate: func(doc map[string]any) {
				doc["scripted_server"].(map[string]any)["job_transitions"] = []any{
					map[string]any{
						"job_id": "job_1",
						"kind":   "drive.bogus_kind",
						"steps":  []any{map[string]any{"status": "succeeded"}},
					},
				}
			},
			wantError: "not a real Drive job kind",
		},
		{
			name: "unresolved_template_binding",
			stem: "99-negative-regression",
			mutate: func(doc map[string]any) {
				stub := doc["scripted_server"].(map[string]any)["stubs"].([]any)[0].(map[string]any)
				resp := stub["respond"].(map[string]any)
				body := resp["body_json"].(map[string]any)
				body["id"] = "{{tmp_missing_99}}"
			},
			wantError: "unresolved template binding",
		},
		{
			name: "mismatched_staged_content_sha256",
			stem: "99-negative-regression",
			mutate: func(doc map[string]any) {
				init := doc["initial_state"].(map[string]any)
				sf := init["staged_files"].([]any)[0].(map[string]any)
				sf["content_sha256"] = strings.Repeat("0", 64)
			},
			wantError: "content_sha256 =",
		},
		{
			name: "mismatched_remote_item_content_sha256",
			stem: "99-negative-regression",
			mutate: func(doc map[string]any) {
				init := doc["initial_state"].(map[string]any)
				init["remote_items"] = []any{
					map[string]any{
						"id":             "itm_remote_1",
						"name":           "r.txt",
						"kind":           "file",
						"path":           "r.txt",
						"size_bytes":     5,
						"content_utf8":   "hello",
						"content_sha256": strings.Repeat("0", 64),
					},
				}
			},
			wantError: "content_sha256 =",
		},
		{
			name: "mismatched_final_item_content_sha256",
			stem: "99-negative-regression",
			mutate: func(doc map[string]any) {
				doc["expected"].(map[string]any)["final_items"] = []any{
					map[string]any{
						"logical_id":     "tmp_file_1",
						"content_utf8":   "hello",
						"content_sha256": strings.Repeat("0", 64),
					},
				}
			},
			wantError: "content_sha256 =",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			doc := baseVector()
			tc.mutate(doc)
			err := validator.validateVectorBytes(tc.stem, marshal(t, doc))
			if err == nil {
				t.Fatalf("expected validation error containing %q, got nil", tc.wantError)
			}
			if !strings.Contains(err.Error(), tc.wantError) {
				t.Fatalf("validation error = %q, want substring %q", err.Error(), tc.wantError)
			}
		})
	}

	// Positive regression check: fault_injection: true permits synthetic 405 & malformed 200 on real route.
	t.Run("fault_injection_allows_synthetic_405_and_malformed_200_on_real_route", func(t *testing.T) {
		t.Parallel()
		doc := baseVector()
		stubs := doc["scripted_server"].(map[string]any)["stubs"].([]any)
		stubs = append(stubs,
			map[string]any{
				"id":              "impact_405",
				"fault_injection": true,
				"when": map[string]any{
					"method":    "POST",
					"path":      "/api/v1/drive/trash/impact",
					"body_json": map[string]any{"item_ids": []any{"itm_1"}},
				},
				"respond": map[string]any{
					"status":   405,
					"body_raw": "method not allowed",
				},
			},
			map[string]any{
				"id":              "impact_malformed_200",
				"fault_injection": true,
				"when": map[string]any{
					"method":    "POST",
					"path":      "/api/v1/drive/trash/impact",
					"body_json": map[string]any{"item_ids": []any{"itm_1"}},
				},
				"respond": map[string]any{
					"status":   200,
					"body_raw": "{not-valid-json",
				},
			},
		)
		doc["scripted_server"].(map[string]any)["stubs"] = stubs
		if err := validator.validateVectorBytes("99-negative-regression", marshal(t, doc)); err != nil {
			t.Fatalf("fault_injection stubs unexpectedly failed: %v", err)
		}
	})

	// Schema audit checks: rejects both format keyword and unknown Draft 2020-12 keywords.
	t.Run("schema_audit_rejects_format_keyword", func(t *testing.T) {
		t.Parallel()
		badSchema := []byte(`{"$schema":"https://json-schema.org/draft/2020-12/schema","type":"object","properties":{"ts":{"type":"string","format":"date-time"}}}`)
		if _, err := compileAndAuditContractSchema(badSchema); err == nil || !strings.Contains(err.Error(), "format") {
			t.Fatalf("expected format rejection error, got %v", err)
		}
	})

	t.Run("schema_audit_rejects_unknown_keyword_typo", func(t *testing.T) {
		t.Parallel()
		badSchema := []byte(`{"$schema":"https://json-schema.org/draft/2020-12/schema","type":"object","propreties":{}}`)
		if _, err := compileAndAuditContractSchema(badSchema); err == nil || !strings.Contains(err.Error(), "unknown Draft 2020-12 keyword") {
			t.Fatalf("expected unknown keyword rejection error, got %v", err)
		}
	})

	// Forward-compatibility checks for #1610 vector shapes (tus_wire, Share-Link holds & real 401/403/429, conflict_resolution, mobile_capability_gate).
	t.Run("forward_compat_tus_wire_offset_mismatch_and_404_restart", func(t *testing.T) {
		t.Parallel()
		doc := baseVector()
		meta := doc["metadata"].(map[string]any)
		meta["tier"] = "tus_wire"
		meta["upload_limits"] = map[string]any{
			"simple_upload_max_bytes": 64,
			"tus_chunk_size_bytes":    64,
		}
		doc["scripted_server"].(map[string]any)["stubs"] = []any{
			map[string]any{
				"id": "tus_patch_mismatch",
				"when": map[string]any{
					"method":        "PATCH",
					"path":          "/api/v1/uploads/upl_0195a000000070008000000000002001",
					"upload_offset": 0,
				},
				"respond": map[string]any{
					"status": 409,
					"headers": map[string]any{
						"Upload-Offset": "64",
						"Tus-Resumable": "1.0.0",
					},
					"body_json": map[string]any{
						"type":          "urn:outpost:error:upload_offset_mismatch",
						"title":         "Conflict",
						"status":        409,
						"code":          "upload_offset_mismatch",
						"detail":        "Upload-Offset does not match the server's saved offset.",
						"upload_offset": 64,
					},
				},
			},
			map[string]any{
				"id": "tus_head_resync",
				"when": map[string]any{
					"method": "HEAD",
					"path":   "/api/v1/uploads/upl_0195a000000070008000000000002001",
				},
				"respond": map[string]any{
					"status": 200,
					"headers": map[string]any{
						"Tus-Resumable": "1.0.0",
						"Upload-Offset": "64",
						"Upload-Length": "128",
					},
				},
			},
		}
		if err := validator.validateVectorBytes("99-negative-regression", marshal(t, doc)); err != nil {
			t.Fatalf("tus_wire forward-compat fixture failed: %v", err)
		}
	})

	t.Run("forward_compat_trash_impact_real_401_403_429_and_capability_upgrade", func(t *testing.T) {
		t.Parallel()
		doc := baseVector()
		meta := doc["metadata"].(map[string]any)
		meta["tier"] = "mobile_capability_gate"
		meta["capabilities"] = []any{"drive_write_etag"}
		doc["scripted_server"].(map[string]any)["stubs"] = []any{
			map[string]any{
				"id": "impact_401",
				"when": map[string]any{
					"method":    "POST",
					"path":      "/api/v1/drive/trash/impact",
					"body_json": map[string]any{"item_ids": []any{"itm_1"}},
				},
				"respond": map[string]any{
					"status": 401,
					"body_json": map[string]any{
						"type":   "urn:outpost:error:unauthenticated",
						"title":  "Unauthorized",
						"status": 401,
						"code":   "unauthenticated",
						"detail": "authentication required",
					},
				},
			},
			map[string]any{
				"id": "impact_403",
				"when": map[string]any{
					"method":    "POST",
					"path":      "/api/v1/drive/trash/impact",
					"body_json": map[string]any{"item_ids": []any{"itm_1"}},
				},
				"respond": map[string]any{
					"status": 403,
					"body_json": map[string]any{
						"type":   "urn:outpost:error:sharing_paused",
						"title":  "Forbidden",
						"status": 403,
						"code":   "sharing_paused",
						"detail": "Sharing is currently paused by an Instance Admin.",
					},
				},
			},
			map[string]any{
				"id": "impact_429",
				"when": map[string]any{
					"method":    "POST",
					"path":      "/api/v1/drive/trash/impact",
					"body_json": map[string]any{"item_ids": []any{"itm_1"}},
				},
				"respond": map[string]any{
					"status":  429,
					"headers": map[string]any{"Retry-After": "5"},
					"body_json": map[string]any{
						"type":                "urn:outpost:error:rate_limited",
						"title":               "Too Many Requests",
						"status":              429,
						"code":                "rate_limited",
						"detail":              "too many requests; try again in 5 seconds",
						"retry_after_seconds": 5,
					},
				},
			},
		}
		doc["actions"] = []any{
			map[string]any{
				"type": "drain_until_quiescent",
				"expect": map[string]any{
					"change_outcomes": []any{
						map[string]any{"change_id": "chg_1", "status": "held_capability"},
					},
				},
			},
			map[string]any{
				"type":         "upgrade_capabilities",
				"capabilities": []any{"drive_write_etag", "drive_mutation_preconditions"},
			},
			map[string]any{
				"type": "drain_until_quiescent",
			},
		}
		if err := validator.validateVectorBytes("99-negative-regression", marshal(t, doc)); err != nil {
			t.Fatalf("mobile_capability_gate + trash/impact real errors fixture failed: %v", err)
		}
	})

	t.Run("forward_compat_conflict_resolution_actions", func(t *testing.T) {
		t.Parallel()
		doc := baseVector()
		meta := doc["metadata"].(map[string]any)
		meta["tier"] = "conflict_resolution"
		meta["device_name"] = ""
		doc["actions"] = []any{
			map[string]any{"type": "drain_until_quiescent"},
			map[string]any{"type": "resolve_conflict", "item_id": "tmp_file_1", "resolution": "keep_both"},
			map[string]any{"type": "drain_until_quiescent"},
		}
		if err := validator.validateVectorBytes("99-negative-regression", marshal(t, doc)); err != nil {
			t.Fatalf("conflict_resolution forward-compat fixture failed: %v", err)
		}
	})
}
