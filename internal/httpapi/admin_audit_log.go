package httpapi

import (
	"context"
	"database/sql"
	"encoding/csv"
	"encoding/json"
	"io"
	"net/http"
	"reflect"
	"strings"
	"time"

	"github.com/danielgtaylor/huma/v2"
	"github.com/danielgtaylor/huma/v2/adapters/humachi"
	"github.com/go-chi/chi/v5"

	"github.com/tumbleweedlabs/outpost/internal/auditaction"
	"github.com/tumbleweedlabs/outpost/internal/db"
	"github.com/tumbleweedlabs/outpost/internal/db/sqlcgen"
	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/logging"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
)

const (
	adminAuditLogPath         = "/api/v1/admin/audit-log"
	adminAuditLogExportPath   = adminAuditLogPath + "/export"
	adminAuditExportBatchSize = 200
)

// AdminAuditLogEntry represents one append-only record in the Instance-wide
// Admin Audit Log.
type AdminAuditLogEntry struct {
	ID            string          `json:"id" doc:"Type-prefixed UUIDv7 audit log identifier (aud_...)."`
	ActorType     string          `json:"actor_type" doc:"Actor category (user, cli, env, system, anonymous)."`
	ActorID       string          `json:"actor_id" doc:"Actor identifier (User ID, cli, env, system component, or anonymous)."`
	ActorEmail    *string         `json:"actor_email,omitempty" doc:"Current email address of the acting User when actor_type is user and the account exists."`
	ActorUsername *string         `json:"actor_username,omitempty" doc:"Current username of the acting User when actor_type is user and the account exists."`
	Action        string          `json:"action" doc:"Audited security or administration action name."`
	ActionLabel   string          `json:"action_label" doc:"The action in plain English, for display (for example Signed in). Exports keep the raw action name."`
	TargetType    *string         `json:"target_type,omitempty" doc:"Optional target resource kind."`
	TargetID      *string         `json:"target_id,omitempty" doc:"Optional target resource identifier."`
	TargetName    *string         `json:"target_name,omitempty" doc:"Current display name, or email when no display name is set, of the target User when target_type is user or workspace and the account exists."`
	ClientIP      *string         `json:"client_ip,omitempty" doc:"Trusted client IP observed when the event occurred."`
	Metadata      json.RawMessage `json:"metadata" doc:"Redacted structured event metadata."`
	CreatedAt     time.Time       `json:"created_at" doc:"Event timestamp (UTC RFC 3339)."`
}

// AdminAuditLogPage is the keyset-paginated payload of GET /api/v1/admin/audit-log.
type AdminAuditLogPage struct {
	Items         []AdminAuditLogEntry `json:"items" doc:"Audit log entries in this page, newest first."`
	NextCursor    *string              `json:"next_cursor" doc:"Opaque cursor for fetching the next page, or null when no more entries exist."`
	HasMore       bool                 `json:"has_more" doc:"True when additional entries exist beyond this page."`
	Actions       []string             `json:"actions" doc:"Distinct audit action names currently recorded on the Instance, sorted alphabetically. Populated on the first page (when cursor is omitted)."`
	ActionLabels  map[string]string    `json:"action_labels" doc:"The plain-English label for each name in actions."`
	RetentionDays int                  `json:"retention_days" doc:"Configured retention period in days before old entries are pruned."`
}

type adminAuditLogListInput struct {
	Cursor   string `query:"cursor" required:"false" doc:"Opaque keyset pagination cursor from a previous response."`
	Limit    int    `query:"limit" default:"50" minimum:"1" maximum:"200" doc:"Maximum number of entries to return (default 50, max 200)."`
	Action   string `query:"action" required:"false" maxLength:"128" doc:"Optional exact audit action filter (for example admin.user_created)."`
	Actor    string `query:"actor" required:"false" maxLength:"254" doc:"Optional case-insensitive actor filter matching User email, username, display name, actor ID, or actor type (for example cli)."`
	From     string `query:"from" required:"false" maxLength:"64" doc:"Optional inclusive start date (YYYY-MM-DD, interpreted in timezone) or RFC 3339 timestamp."`
	To       string `query:"to" required:"false" maxLength:"64" doc:"Optional inclusive end date (YYYY-MM-DD, interpreted in timezone) or RFC 3339 timestamp."`
	Timezone string `query:"timezone" default:"UTC" maxLength:"128" doc:"IANA time zone in which date-only from/to filters are interpreted."`
}

type adminAuditLogListOutput struct {
	CacheControl string `header:"Cache-Control"`
	Body         AdminAuditLogPage
}

type adminAuditLogExportInput struct {
	Format   string `query:"format" default:"json" enum:"json,csv" doc:"Export file format (json or csv)."`
	Action   string `query:"action" required:"false" maxLength:"128" doc:"Optional exact audit action filter."`
	Actor    string `query:"actor" required:"false" maxLength:"254" doc:"Optional case-insensitive actor filter."`
	From     string `query:"from" required:"false" maxLength:"64" doc:"Optional inclusive start date (YYYY-MM-DD, interpreted in timezone) or RFC 3339 timestamp."`
	To       string `query:"to" required:"false" maxLength:"64" doc:"Optional inclusive end date (YYYY-MM-DD, interpreted in timezone) or RFC 3339 timestamp."`
	Timezone string `query:"timezone" default:"UTC" maxLength:"128" doc:"IANA time zone in which date-only from/to filters are interpreted."`
	Check    bool   `query:"check" required:"false" doc:"Validate filters and authorization, returning 204 without streaming the export."`
}

type auditLogFilter struct {
	action   string
	actor    string
	fromTime string
	toTime   string
}

type auditLogRow struct {
	ID            string
	ActorType     string
	ActorID       string
	Action        string
	TargetType    sql.NullString
	TargetID      sql.NullString
	ClientIP      sql.NullString
	MetadataJSON  string
	CreatedAt     string
	ActorEmail    sql.NullString
	ActorUsername sql.NullString
	TargetName    string
}

// registerAdminAuditLog mounts Admin Audit Log routes (filtered keyset-paginated
// listing and streaming JSON/CSV export). Audit entries are strictly read-only
// and append-only through the HTTP API.
func registerAdminAuditLog(_ chi.Router, _ huma.API, adminAPI, _ huma.API, deps Dependencies) {
	listOp := accountOperation("listAdminAuditLog", http.MethodGet, adminAuditLogPath, "List Instance audit log entries", adminTag)
	listOp.Description = "Returns a keyset-paginated, read-only list of security and administration audit entries newest first, with optional action, actor, and date-range filters."
	listOp.Errors = []int{http.StatusUnauthorized, http.StatusForbidden, http.StatusUnprocessableEntity}
	huma.Register(adminAPI, listOp, func(ctx context.Context, input *adminAuditLogListInput) (*adminAuditLogListOutput, error) {
		store, err := availableAuditStore(ctx, deps)
		if err != nil {
			return nil, err
		}
		cursor, limit, err := parseAdminCursor(ctx, input.Cursor, input.Limit, id.PrefixAuditLog)
		if err != nil {
			return nil, err
		}
		filter, err := parseAuditLogFilter(ctx, input.Action, input.Actor, input.From, input.To, input.Timezone)
		if err != nil {
			return nil, err
		}

		isFirstPage := strings.TrimSpace(input.Cursor) == ""
		var (
			rows    []auditLogRow
			actions []string
		)
		if err := store.ReadTx(ctx, func(ctx context.Context, q *sqlcgen.Queries) error {
			var qerr error
			rows, qerr = queryAdminAuditRows(ctx, q, filter, cursor, int64(limit+1))
			if qerr != nil {
				return qerr
			}
			if isFirstPage {
				actions, qerr = q.ListAdminAuditLogActions(ctx)
			}
			return qerr
		}); err != nil {
			if deps.Logger != nil {
				logging.FromContext(ctx, deps.Logger).ErrorContext(ctx, "failed to list audit log", "error", err)
			}
			p := NewProblem(http.StatusInternalServerError, "internal_error", "failed to load audit log")
			p.RequestID = logging.RequestIDFromContext(ctx)
			return nil, p
		}

		page, err := pagination.BuildPage(rows, limit, func(r auditLogRow) pagination.Cursor {
			return pagination.Cursor{Timestamp: r.CreatedAt, ID: r.ID}
		})
		if err != nil {
			p := NewProblem(http.StatusInternalServerError, "internal_error", "failed to encode audit log cursor")
			p.RequestID = logging.RequestIDFromContext(ctx)
			return nil, p
		}

		entries := make([]AdminAuditLogEntry, 0, len(page.Items))
		for _, row := range page.Items {
			entries = append(entries, auditEntryFromRow(row))
		}
		if actions == nil {
			actions = []string{}
		}
		actionLabels := make(map[string]string, len(actions))
		for _, action := range actions {
			actionLabels[action] = auditaction.Label(action)
		}

		retentionDays := 90
		if deps.Config != nil {
			if cfg := deps.Config(); cfg != nil && cfg.AuditRetentionDays > 0 {
				retentionDays = cfg.AuditRetentionDays
			}
		}

		return &adminAuditLogListOutput{
			CacheControl: "no-store",
			Body: AdminAuditLogPage{
				Items:         entries,
				NextCursor:    page.NextCursor,
				HasMore:       page.HasMore,
				Actions:       actions,
				ActionLabels:  actionLabels,
				RetentionDays: retentionDays,
			},
		}, nil
	})

	entrySchema := adminAPI.OpenAPI().Components.Schemas.Schema(reflect.TypeFor[AdminAuditLogEntry](), true, "AdminAuditLogEntry")
	stringType := &huma.Schema{Type: huma.TypeString}
	exportOp := accountOperation("exportAdminAuditLog", http.MethodGet, adminAuditLogExportPath, "Export filtered audit log entries as JSON or CSV", adminTag)
	exportOp.Description = "Streams all audit log entries matching the supplied filters (newest first) as a JSON array or CSV attachment."
	exportOp.Errors = []int{http.StatusUnauthorized, http.StatusForbidden, http.StatusUnprocessableEntity}
	exportOp.Responses = map[string]*huma.Response{
		"200": {
			Description: "Streamed JSON or CSV export of matching audit log entries.",
			Headers: map[string]*huma.Header{
				"Cache-Control":          {Description: "Always no-store.", Schema: stringType},
				"Content-Disposition":    {Description: "Attachment filename for the requested format.", Schema: stringType},
				"X-Content-Type-Options": {Description: "Always nosniff.", Schema: stringType},
			},
			Content: map[string]*huma.MediaType{
				"application/json": {Schema: &huma.Schema{Type: huma.TypeArray, Items: entrySchema}},
				"text/csv":         {Schema: &huma.Schema{Type: huma.TypeString, Format: "binary"}},
			},
		},
		"204": {
			Description: "Export filter check succeeded (when check=true). No export body was streamed.",
		},
	}
	huma.Register(adminAPI, exportOp, func(ctx context.Context, input *adminAuditLogExportInput) (*huma.StreamResponse, error) {
		store, err := availableAuditStore(ctx, deps)
		if err != nil {
			return nil, err
		}
		format := strings.ToLower(strings.TrimSpace(input.Format))
		if format == "" {
			format = "json"
		}
		if format != "json" && format != "csv" {
			p := NewProblem(http.StatusUnprocessableEntity, "validation_failed", "format must be json or csv")
			p.Errors = []FieldError{{Location: "query.format", Message: "format must be json or csv", Code: "invalid_format"}}
			p.RequestID = logging.RequestIDFromContext(ctx)
			return nil, p
		}
		filter, err := parseAuditLogFilter(ctx, input.Action, input.Actor, input.From, input.To, input.Timezone)
		if err != nil {
			return nil, err
		}
		if input.Check {
			return &huma.StreamResponse{Body: func(hc huma.Context) {
				_, w := humachi.Unwrap(hc)
				w.Header().Set("Cache-Control", "no-store")
				w.Header().Set("X-Content-Type-Options", "nosniff")
				w.WriteHeader(http.StatusNoContent)
			}}, nil
		}

		return &huma.StreamResponse{Body: func(hc huma.Context) {
			r, w := humachi.Unwrap(hc)
			started := false
			err := store.ReadTx(r.Context(), func(ctx context.Context, q *sqlcgen.Queries) error {
				return streamAuditLogExport(ctx, q, w, format, filter, &started)
			})
			switch {
			case err == nil:
				return
			case started:
				if r.Context().Err() == nil {
					if deps.Logger != nil {
						logging.FromContext(r.Context(), deps.Logger).ErrorContext(r.Context(), "audit log export failed mid-stream", "format", format, "error", err)
					}
					panic(http.ErrAbortHandler)
				}
			default:
				if deps.Logger != nil {
					logging.FromContext(r.Context(), deps.Logger).ErrorContext(r.Context(), "failed to export audit log", "format", format, "error", err)
				}
				WriteProblem(w, r, NewProblem(http.StatusInternalServerError, "internal_error", "failed to export audit log"))
			}
		}}, nil
	})
}

func availableAuditStore(ctx context.Context, deps Dependencies) (*db.Store, error) {
	if deps.Store != nil {
		if store := deps.Store(); store != nil {
			return store, nil
		}
	}
	p := NewProblem(http.StatusServiceUnavailable, "service_unavailable", "database unavailable")
	p.RequestID = logging.RequestIDFromContext(ctx)
	return nil, p
}

// parseAdminCursor reads the limit and keyset cursor of an Admin list ordered
// by time and then ID. The cursor's ID must carry prefix.
func parseAdminCursor(ctx context.Context, rawCursor string, limit int, prefix id.Prefix) (pagination.Cursor, int, error) {
	normLimit, err := pagination.NormalizeLimit(limit)
	if err != nil {
		p := NewProblem(http.StatusUnprocessableEntity, "validation_failed", err.Error())
		p.Errors = []FieldError{{Location: "query.limit", Message: err.Error(), Code: "invalid_limit"}}
		p.RequestID = logging.RequestIDFromContext(ctx)
		return pagination.Cursor{}, 0, p
	}
	rawCursor = strings.TrimSpace(rawCursor)
	if rawCursor == "" {
		return pagination.Cursor{Timestamp: "~", ID: "~"}, normLimit, nil
	}
	cur, err := pagination.DecodeCursor(rawCursor)
	if err != nil {
		p := NewProblem(http.StatusUnprocessableEntity, "invalid_cursor", err.Error())
		p.Errors = []FieldError{{Location: "query.cursor", Message: err.Error(), Code: "invalid_cursor"}}
		p.RequestID = logging.RequestIDFromContext(ctx)
		return pagination.Cursor{}, 0, p
	}
	if _, err := time.Parse(time.RFC3339Nano, cur.Timestamp); err != nil || !id.IsValid(prefix, cur.ID) {
		p := NewProblem(http.StatusUnprocessableEntity, "invalid_cursor", pagination.ErrInvalidCursor.Error())
		p.Errors = []FieldError{{Location: "query.cursor", Message: pagination.ErrInvalidCursor.Error(), Code: "invalid_cursor"}}
		p.RequestID = logging.RequestIDFromContext(ctx)
		return pagination.Cursor{}, 0, p
	}
	return cur, normLimit, nil
}

func parseAuditLogFilter(ctx context.Context, action, actor, fromRaw, toRaw, timezoneRaw string) (auditLogFilter, error) {
	loc := time.UTC
	if tz := strings.TrimSpace(timezoneRaw); tz != "" {
		parsedLoc, err := time.LoadLocation(tz)
		if err != nil {
			p := NewProblem(http.StatusUnprocessableEntity, "validation_failed", "timezone must be a valid IANA time zone name")
			p.Errors = []FieldError{{Location: "query.timezone", Message: "invalid IANA time zone", Code: "invalid_timezone"}}
			p.RequestID = logging.RequestIDFromContext(ctx)
			return auditLogFilter{}, p
		}
		loc = parsedLoc
	}

	f := auditLogFilter{
		action:   strings.TrimSpace(action),
		actor:    db.FoldText(strings.TrimSpace(actor)),
		fromTime: "",
		toTime:   "~",
	}

	var hasFrom, hasTo bool
	if raw := strings.TrimSpace(fromRaw); raw != "" {
		parsed, err := parseAuditBound(raw, loc, false)
		if err != nil {
			p := NewProblem(http.StatusUnprocessableEntity, "validation_failed", "from must be a YYYY-MM-DD date or RFC 3339 timestamp")
			p.Errors = []FieldError{{Location: "query.from", Message: "must be a YYYY-MM-DD date or RFC 3339 timestamp", Code: "invalid_date"}}
			p.RequestID = logging.RequestIDFromContext(ctx)
			return auditLogFilter{}, p
		}
		f.fromTime = parsed
		hasFrom = true
	}
	if raw := strings.TrimSpace(toRaw); raw != "" {
		parsed, err := parseAuditBound(raw, loc, true)
		if err != nil {
			p := NewProblem(http.StatusUnprocessableEntity, "validation_failed", "to must be a YYYY-MM-DD date or RFC 3339 timestamp")
			p.Errors = []FieldError{{Location: "query.to", Message: "must be a YYYY-MM-DD date or RFC 3339 timestamp", Code: "invalid_date"}}
			p.RequestID = logging.RequestIDFromContext(ctx)
			return auditLogFilter{}, p
		}
		f.toTime = parsed
		hasTo = true
	}
	if hasFrom && hasTo && f.fromTime > f.toTime {
		p := NewProblem(http.StatusUnprocessableEntity, "validation_failed", "from must not be after to")
		p.Errors = []FieldError{{Location: "query.from", Message: "from must not be after to", Code: "invalid_date_range"}}
		p.RequestID = logging.RequestIDFromContext(ctx)
		return auditLogFilter{}, p
	}
	return f, nil
}

func parseAuditBound(raw string, loc *time.Location, endOfDay bool) (string, error) {
	if len(raw) == len(time.DateOnly) {
		if d, err := time.Parse(time.DateOnly, raw); err == nil {
			y, m, day := d.Date()
			var bound time.Time
			if endOfDay {
				bound = time.Date(y, m, day+1, 0, 0, 0, 0, loc).Add(-time.Microsecond)
			} else {
				bound = time.Date(y, m, day, 0, 0, 0, 0, loc)
			}
			return db.FormatTime(bound.UTC()), nil
		}
	}
	t, err := time.Parse(time.RFC3339Nano, raw)
	if err != nil {
		return "", err
	}
	return db.FormatTime(t.UTC()), nil
}

func queryAdminAuditRows(ctx context.Context, q *sqlcgen.Queries, filter auditLogFilter, cursor pagination.Cursor, limit int64) ([]auditLogRow, error) {
	if filter.action != "" {
		rows, err := q.ListAdminAuditLogsByAction(ctx, sqlcgen.ListAdminAuditLogsByActionParams{
			Action:     filter.action,
			BeforeTime: cursor.Timestamp,
			BeforeID:   cursor.ID,
			FromTime:   filter.fromTime,
			ToTime:     filter.toTime,
			Actor:      filter.actor,
			PageSize:   limit,
		})
		if err != nil {
			return nil, err
		}
		out := make([]auditLogRow, 0, len(rows))
		for _, r := range rows {
			out = append(out, auditLogRow{
				ID:            r.ID,
				ActorType:     r.ActorType,
				ActorID:       r.ActorID,
				Action:        r.Action,
				TargetType:    r.TargetType,
				TargetID:      r.TargetID,
				ClientIP:      r.ClientIp,
				MetadataJSON:  r.MetadataJson,
				CreatedAt:     r.CreatedAt,
				ActorEmail:    r.ActorEmail,
				ActorUsername: r.ActorUsername,
				TargetName:    r.TargetName,
			})
		}
		return out, nil
	}

	rows, err := q.ListAdminAuditLogs(ctx, sqlcgen.ListAdminAuditLogsParams{
		BeforeTime: cursor.Timestamp,
		BeforeID:   cursor.ID,
		FromTime:   filter.fromTime,
		ToTime:     filter.toTime,
		Actor:      filter.actor,
		PageSize:   limit,
	})
	if err != nil {
		return nil, err
	}
	out := make([]auditLogRow, 0, len(rows))
	for _, r := range rows {
		out = append(out, auditLogRow{
			ID:            r.ID,
			ActorType:     r.ActorType,
			ActorID:       r.ActorID,
			Action:        r.Action,
			TargetType:    r.TargetType,
			TargetID:      r.TargetID,
			ClientIP:      r.ClientIp,
			MetadataJSON:  r.MetadataJson,
			CreatedAt:     r.CreatedAt,
			ActorEmail:    r.ActorEmail,
			ActorUsername: r.ActorUsername,
			TargetName:    r.TargetName,
		})
	}
	return out, nil
}

func auditEntryFromRow(r auditLogRow) AdminAuditLogEntry {
	createdAt, _ := time.Parse(time.RFC3339Nano, r.CreatedAt)
	meta := json.RawMessage("{}")
	if strings.TrimSpace(r.MetadataJSON) != "" && json.Valid([]byte(r.MetadataJSON)) {
		meta = json.RawMessage(r.MetadataJSON)
	}
	return AdminAuditLogEntry{
		ID:            r.ID,
		ActorType:     r.ActorType,
		ActorID:       r.ActorID,
		ActorEmail:    nullStringPtr(r.ActorEmail),
		ActorUsername: nullStringPtr(r.ActorUsername),
		Action:        r.Action,
		ActionLabel:   auditaction.Label(r.Action),
		TargetType:    nullStringPtr(r.TargetType),
		TargetID:      nullStringPtr(r.TargetID),
		TargetName:    nullStringPtr(sql.NullString{String: r.TargetName, Valid: true}),
		ClientIP:      nullStringPtr(r.ClientIP),
		Metadata:      meta,
		CreatedAt:     createdAt.UTC(),
	}
}

func nullStringPtr(v sql.NullString) *string {
	if !v.Valid || v.String == "" {
		return nil
	}
	s := v.String
	return &s
}

// csvSafeCell neutralizes spreadsheet formula injection when exported CSV files
// are opened in Excel or Google Sheets.
func csvSafeCell(s string) string {
	if s == "" {
		return s
	}
	switch s[0] {
	case '=', '+', '-', '@', '\t', '\r', '\n':
		return "'" + s
	}
	if trimmed := strings.TrimLeft(s, " \t\r\n"); trimmed != "" {
		switch trimmed[0] {
		case '=', '+', '-', '@':
			return "'" + s
		}
	}
	return s
}

func streamAuditLogExport(ctx context.Context, q *sqlcgen.Queries, w http.ResponseWriter, format string, filter auditLogFilter, started *bool) error {
	cursor := pagination.Cursor{Timestamp: "~", ID: "~"}
	rows, err := queryAdminAuditRows(ctx, q, filter, cursor, adminAuditExportBatchSize)
	if err != nil {
		return err
	}

	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	if format == "csv" {
		w.Header().Set("Content-Type", "text/csv; charset=utf-8")
		w.Header().Set("Content-Disposition", `attachment; filename="outpost-audit-log.csv"`)
	} else {
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		w.Header().Set("Content-Disposition", `attachment; filename="outpost-audit-log.json"`)
	}
	w.WriteHeader(http.StatusOK)
	*started = true

	flusher, _ := w.(http.Flusher)

	if format == "csv" {
		cw := csv.NewWriter(w)
		if err := cw.Write([]string{
			"id", "created_at", "actor_type", "actor_id", "actor_email",
			"actor_username", "action", "target_type", "target_id", "client_ip", "metadata",
		}); err != nil {
			return err
		}
		for {
			for _, row := range rows {
				entry := auditEntryFromRow(row)
				if err := cw.Write([]string{
					csvSafeCell(entry.ID),
					csvSafeCell(entry.CreatedAt.UTC().Format(time.RFC3339Nano)),
					csvSafeCell(entry.ActorType),
					csvSafeCell(entry.ActorID),
					csvSafeCell(ptrStringValue(entry.ActorEmail)),
					csvSafeCell(ptrStringValue(entry.ActorUsername)),
					csvSafeCell(entry.Action),
					csvSafeCell(ptrStringValue(entry.TargetType)),
					csvSafeCell(ptrStringValue(entry.TargetID)),
					csvSafeCell(ptrStringValue(entry.ClientIP)),
					csvSafeCell(string(entry.Metadata)),
				}); err != nil {
					return err
				}
			}
			cw.Flush()
			if err := cw.Error(); err != nil {
				return err
			}
			if flusher != nil {
				flusher.Flush()
			}
			if len(rows) < adminAuditExportBatchSize {
				return nil
			}
			last := rows[len(rows)-1]
			cursor = pagination.Cursor{Timestamp: last.CreatedAt, ID: last.ID}
			rows, err = queryAdminAuditRows(ctx, q, filter, cursor, adminAuditExportBatchSize)
			if err != nil {
				return err
			}
		}
	}

	if _, err := io.WriteString(w, "["); err != nil {
		return err
	}
	first := true
	for {
		for _, row := range rows {
			entry := auditEntryFromRow(row)
			encoded, err := json.Marshal(entry)
			if err != nil {
				return err
			}
			if !first {
				if _, err := io.WriteString(w, ",\n"); err != nil {
					return err
				}
			} else {
				if _, err := io.WriteString(w, "\n"); err != nil {
					return err
				}
				first = false
			}
			if _, err := w.Write(encoded); err != nil {
				return err
			}
		}
		if flusher != nil {
			flusher.Flush()
		}
		if len(rows) < adminAuditExportBatchSize {
			break
		}
		last := rows[len(rows)-1]
		cursor = pagination.Cursor{Timestamp: last.CreatedAt, ID: last.ID}
		rows, err = queryAdminAuditRows(ctx, q, filter, cursor, adminAuditExportBatchSize)
		if err != nil {
			return err
		}
	}
	if !first {
		if _, err := io.WriteString(w, "\n"); err != nil {
			return err
		}
	}
	_, err = io.WriteString(w, "]\n")
	return err
}

func ptrStringValue(v *string) string {
	if v == nil {
		return ""
	}
	return *v
}
