package httpapi

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"fmt"
	"net/http"
	"strconv"
	"strings"

	"github.com/danielgtaylor/huma/v2"
	"github.com/danielgtaylor/huma/v2/adapters/humachi"

	"github.com/tumbleweedlabs/outpost/internal/authctx"
	wsync "github.com/tumbleweedlabs/outpost/internal/sync"
	"github.com/tumbleweedlabs/outpost/internal/version"
)

type latestSeqReader interface {
	LatestSeq(ctx context.Context, workspaceID string) (int64, error)
}

type driveConditionalHook interface {
	IsWorkspaceReady(workspaceID string) bool
	TouchWorkspace(workspaceID string)
}

type conditionalGETOptions struct {
	SyncFn          func() latestSeqReader
	DriveFn         func() driveConditionalHook
	ServerVersionFn func() string
	BootNonce       string
}

func generateBootNonce() string {
	var b [16]byte
	_, _ = rand.Read(b[:])
	return hex.EncodeToString(b[:])
}

// conditionalGETAllowlist is the explicit allowlist of workspace_changes-pure
// collection and snapshot GET routes eligible for middleware-only weak ETag
// generation and If-None-Match -> 304 Not Modified short-circuiting.
//
// Excluded by design:
//   - Time-dependent endpoints: /calendar/reminders, /tasks/reminders,
//     /tasks, /tasks/counts, /tasks/columns, /mail/follow-ups*, /mail/snoozes/counts,
//     /mail/scheduled, /mail/outbox, /mail/search, /calendar/trash*, /contacts/trash*,
//     /drive/trash, /shares.
//   - Ephemeral/operational status endpoints: /mail/accounts, /mail/folders
//     (last_synced_at updates on idle polls without workspace_changes),
//     /mail/rules/runs, /drive/watch, /drive/jobs, /me/capabilities,
//     /me/storage/usage, /admin/*.
//   - Single-item endpoints that emit strong ETags for If-Match optimistic concurrency
//     (/notes/{id}, /notes/scratchpad, /me/preferences, /calendar/events/{id}, etc.).
var conditionalGETAllowlist = map[string]struct{}{
	// Mail collections & snapshots
	"/api/v1/mail/conversations":            {},
	"/api/v1/mail/messages":                 {},
	"/api/v1/mail/views":                    {},
	"/api/v1/mail/views/{id}/conversations": {},
	"/api/v1/mail/views/{id}/messages":      {},
	"/api/v1/mail/vips":                     {},
	"/api/v1/mail/rules":                    {},

	// Calendar collections & snapshots
	"/api/v1/calendars":            {},
	"/api/v1/calendar/events":      {},
	"/api/v1/calendar/occurrences": {},
	"/api/v1/calendar/birthdays":   {},

	// Contacts collections & snapshots
	"/api/v1/address-books":                    {},
	"/api/v1/address-books/{id}/contacts":      {},
	"/api/v1/address-books/{id}/contacts/index": {},
	"/api/v1/address-books/{id}/groups":        {},
	"/api/v1/contacts":                         {},
	"/api/v1/contacts/index":                   {},
	"/api/v1/contacts/{id}/groups":             {},

	// Drive collections & snapshots
	"/api/v1/drive/items": {},
	"/api/v1/drive/tags":  {},

	// Notes collections & snapshots
	"/api/v1/notes":                      {},
	"/api/v1/notes/folders":              {},
	"/api/v1/notes/tags":                 {},
	"/api/v1/notes/property-suggestions": {},

	// Tasks tags & Shared tags
	"/api/v1/tasks/tags": {},
	"/api/v1/tags":       {},
}

func isConditionalGETAllowlisted(op *huma.Operation) bool {
	if op == nil || op.Method != http.MethodGet {
		return false
	}
	_, ok := conditionalGETAllowlist[op.Path]
	return ok
}

func isDriveBackedConditionalRoute(opPath string) bool {
	return strings.HasPrefix(opPath, "/api/v1/drive/") ||
		opPath == "/api/v1/notes" ||
		strings.HasPrefix(opPath, "/api/v1/notes/")
}

// humaWorkspaceConditionalGETMiddleware preserves Cache-Control: private, no-store
// on every authenticated Workspace JSON endpoint (without overriding explicit
// handler values such as "no-store") and adds middleware-only weak ETag /
// If-None-Match -> 304 Not Modified short-circuiting on conditionalGETAllowlist.
func humaWorkspaceConditionalGETMiddleware(opts conditionalGETOptions) func(ctx huma.Context, next func(huma.Context)) {
	bootNonce := opts.BootNonce
	if bootNonce == "" {
		bootNonce = generateBootNonce()
	}
	return func(ctx huma.Context, next func(huma.Context)) {
		r, w := humachi.Unwrap(ctx)
		if r == nil || w == nil {
			next(ctx)
			return
		}

		var (
			weakETag        string
			latestSeqHeader string
		)

		op := ctx.Operation()
		if r.Method == http.MethodGet && isConditionalGETAllowlisted(op) {
			if principal, ok := authctx.FromContext(ctx.Context()); ok && principal != nil && principal.WorkspaceID != "" {
				var driveHook driveConditionalHook
				if opts.DriveFn != nil {
					driveHook = opts.DriveFn()
				}
				driveRoute := isDriveBackedConditionalRoute(op.Path)
				// Skip conditional GET while Drive storage is mid-index or unavailable
				// so 503/unavailable states are never hidden behind a cached 304.
				driveReady := !driveRoute || driveHook == nil || driveHook.IsWorkspaceReady(principal.WorkspaceID)

				var reader latestSeqReader
				if driveReady && opts.SyncFn != nil {
					reader = opts.SyncFn()
				}
				if reader != nil {
					// Capture latest_seq strictly BEFORE invoking next(ctx) so
					// the emitted weak ETag is always <= the snapshot read by
					// the handler (linearizable; prevents stale 304s under
					// concurrent writes).
					if seq, err := reader.LatestSeq(ctx.Context(), principal.WorkspaceID); err == nil {
						serverVer := version.ServerVersion
						if opts.ServerVersionFn != nil {
							if v := opts.ServerVersionFn(); v != "" {
								serverVer = v
							}
						}
						weakETag = computeWeakCollectionETag(
							bootNonce,
							principal.UserID,
							principal.WorkspaceID,
							r.URL.Path,
							r.URL.RawQuery,
							serverVer,
							seq,
						)
						latestSeqHeader = strconv.FormatInt(seq, 10)

						if ifNoneMatchMatchesWeakETag(r.Header.Values("If-None-Match"), weakETag) {
							if driveRoute && driveHook != nil {
								// Keep active-workspace Drive/S3 scanning warm even on 304.
								driveHook.TouchWorkspace(principal.WorkspaceID)
							}
							h := w.Header()
							if h.Get("Cache-Control") == "" {
								h.Set("Cache-Control", "private, no-store")
							}
							h.Set("ETag", weakETag)
							h.Set(wsync.HeaderLatestSeq, latestSeqHeader)
							addVaryToken(h, "Accept-Encoding")
							w.WriteHeader(http.StatusNotModified)
							return
						}
					}
				}
			}
		}

		cw := &conditionalResponseWriter{
			ResponseWriter: w,
			weakETag:       weakETag,
			latestSeq:      latestSeqHeader,
		}
		next(humachi.NewContext(op, r.WithContext(ctx.Context()), cw))
	}
}

func computeWeakCollectionETag(bootNonce, userID, workspaceID, routePath, rawQuery, serverVersion string, latestSeq int64) string {
	h := sha256.New()
	writePart := func(s string) {
		var lenBuf [8]byte
		binary.BigEndian.PutUint64(lenBuf[:], uint64(len(s)))
		_, _ = h.Write(lenBuf[:])
		_, _ = h.Write([]byte(s))
	}
	writePart("v1")
	writePart(bootNonce)
	writePart(userID)
	writePart(workspaceID)
	writePart(routePath)
	writePart(rawQuery)
	writePart(serverVersion)
	writePart(strconv.FormatInt(latestSeq, 10))
	sum := h.Sum(nil)
	return fmt.Sprintf(`W/"%x"`, sum[:16])
}

// ifNoneMatchMatchesWeakETag applies RFC 9110 weak entity-tag comparison
// against currentWeakETag across all If-None-Match header values. Wildcard "*"
// is intentionally not short-circuited in middleware so routes with invalid
// query parameters or missing path IDs still execute validation and return
// their proper 404/422 status.
func ifNoneMatchMatchesWeakETag(headerValues []string, currentWeakETag string) bool {
	targetOpaque, ok := extractWeakCompareOpaqueTag(currentWeakETag)
	if !ok {
		return false
	}
	for _, raw := range headerValues {
		for _, candidate := range splitETagList(raw) {
			if candidate == "*" {
				continue
			}
			candOpaque, ok := extractWeakCompareOpaqueTag(candidate)
			if ok && candOpaque == targetOpaque {
				return true
			}
		}
	}
	return false
}

// extractWeakCompareOpaqueTag validates a strong ("...") or weak (W/"...")
// entity-tag per RFC 9110 §8.8.3 (case-sensitive W/ prefix) and returns its
// quoted opaque-tag portion for weak comparison.
func extractWeakCompareOpaqueTag(tag string) (string, bool) {
	tag = strings.TrimSpace(tag)
	if strings.HasPrefix(tag, "W/") {
		tag = tag[2:]
	}
	if len(tag) < 2 || tag[0] != '"' || tag[len(tag)-1] != '"' {
		return "", false
	}
	// Ensure no unquoted internal quotes exist.
	if strings.ContainsRune(tag[1:len(tag)-1], '"') {
		return "", false
	}
	return tag, true
}

func splitETagList(raw string) []string {
	var out []string
	start := 0
	inQuotes := false
	for i := 0; i < len(raw); i++ {
		switch raw[i] {
		case '"':
			inQuotes = !inQuotes
		case ',':
			if !inQuotes {
				if part := strings.TrimSpace(raw[start:i]); part != "" {
					out = append(out, part)
				}
				start = i + 1
			}
		}
	}
	if part := strings.TrimSpace(raw[start:]); part != "" {
		out = append(out, part)
	}
	return out
}

type conditionalResponseWriter struct {
	http.ResponseWriter
	weakETag    string
	latestSeq   string
	wroteHeader bool
}

func (w *conditionalResponseWriter) WriteHeader(code int) {
	if code >= 100 && code < 200 && code != http.StatusSwitchingProtocols {
		w.ResponseWriter.WriteHeader(code)
		return
	}
	if w.wroteHeader {
		return
	}
	w.wroteHeader = true

	h := w.Header()
	if h.Get("Cache-Control") == "" {
		h.Set("Cache-Control", "private, no-store")
	}
	if code == http.StatusOK {
		if w.weakETag != "" && h.Get("ETag") == "" {
			h.Set("ETag", w.weakETag)
		}
		if w.latestSeq != "" && h.Get(wsync.HeaderLatestSeq) == "" {
			h.Set(wsync.HeaderLatestSeq, w.latestSeq)
		}
	}
	w.ResponseWriter.WriteHeader(code)
}

func (w *conditionalResponseWriter) Write(p []byte) (int, error) {
	if !w.wroteHeader {
		w.WriteHeader(http.StatusOK)
	}
	return w.ResponseWriter.Write(p)
}

func (w *conditionalResponseWriter) Unwrap() http.ResponseWriter {
	return w.ResponseWriter
}
