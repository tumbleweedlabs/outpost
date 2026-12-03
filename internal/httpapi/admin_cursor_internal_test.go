package httpapi

import (
	"errors"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/id"
	"github.com/tumbleweedlabs/outpost/internal/logging"
	"github.com/tumbleweedlabs/outpost/internal/pagination"
)

func TestParseAdminCursorChecksTheIDPrefix(t *testing.T) {
	t.Parallel()
	ctx := logging.WithRequestID(t.Context(), "req_cursor")
	jobCursor, err := pagination.EncodeCursor(pagination.Cursor{Timestamp: "2026-12-03T09:00:00Z", ID: id.MustNew(id.PrefixJob)})
	if err != nil {
		t.Fatal(err)
	}

	if cur, limit, err := parseAdminCursor(ctx, "", 0, id.PrefixJob); err != nil || cur.ID != "~" || limit <= 0 {
		t.Fatalf("empty cursor = %+v, %d, %v; want the first page", cur, limit, err)
	}
	if cur, _, err := parseAdminCursor(ctx, jobCursor, 10, id.PrefixJob); err != nil || !id.IsValid(id.PrefixJob, cur.ID) {
		t.Fatalf("job cursor for jobs = %+v, %v; want it accepted", cur, err)
	}
	for name, raw := range map[string]string{"job cursor for the audit log": jobCursor, "garbage": "not-a-cursor"} {
		_, _, err := parseAdminCursor(ctx, raw, 10, id.PrefixAuditLog)
		var p *Problem
		if !errors.As(err, &p) || p.Code != "invalid_cursor" || p.RequestID != "req_cursor" {
			t.Fatalf("%s: err = %v, want an invalid_cursor problem with the request ID", name, err)
		}
	}
}

func TestUnavailableBackupProblemCarriesRequestID(t *testing.T) {
	t.Parallel()
	ctx := logging.WithRequestID(t.Context(), "req_backup")
	_, _, err := availableBackupDeps(ctx, Dependencies{})
	var p *Problem
	if !errors.As(err, &p) || p.Status != 503 || p.RequestID != "req_backup" {
		t.Fatalf("err = %#v, want a 503 problem with the request ID", err)
	}
}
