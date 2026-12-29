package app_test

import (
	"encoding/json"
	"net/http"
	"testing"

	"github.com/tumbleweedlabs/outpost/internal/httpapi"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
	"github.com/tumbleweedlabs/outpost/internal/version"
)

func TestClientProtocolDistinctMobileAndDrivePolicies(t *testing.T) {
	t.Parallel()

	ti := testutil.NewTestInstance(
		t,
		testutil.WithMobileProtocolPolicy(func() version.ClientProtocolPolicy {
			return version.ClientProtocolPolicy{Current: 4, Min: 2, Warn: 3}
		}),
		testutil.WithDriveProtocolPolicy(func() version.ClientProtocolPolicy {
			return version.ClientProtocolPolicy{Current: 6, Min: 4, Warn: 5}
		}),
	)

	// 1. GET /api/v1/meta reports each client track's distinct revisions without swapping.
	metaResp, rawMeta := doJSONReq(t, ti, http.MethodGet, "/api/v1/meta", nil, nil, nil)
	assertAccountStatus(t, metaResp, rawMeta, http.StatusOK, "")

	var meta struct {
		MobileProtocolRevision     int `json:"mobile_protocol_revision"`
		MinMobileProtocolRevision  int `json:"min_mobile_protocol_revision"`
		WarnMobileProtocolRevision int `json:"warn_mobile_protocol_revision"`
		DriveProtocolRevision      int `json:"drive_protocol_revision"`
		MinDriveProtocolRevision   int `json:"min_drive_protocol_revision"`
		WarnDriveProtocolRevision  int `json:"warn_drive_protocol_revision"`
	}
	if err := json.Unmarshal(rawMeta, &meta); err != nil {
		t.Fatalf("decode /api/v1/meta: %v (%s)", err, rawMeta)
	}
	if meta.MobileProtocolRevision != 4 || meta.MinMobileProtocolRevision != 2 || meta.WarnMobileProtocolRevision != 3 {
		t.Fatalf("/api/v1/meta mobile revisions = {%d %d %d}, want {4 2 3}",
			meta.MobileProtocolRevision, meta.MinMobileProtocolRevision, meta.WarnMobileProtocolRevision)
	}
	if meta.DriveProtocolRevision != 6 || meta.MinDriveProtocolRevision != 4 || meta.WarnDriveProtocolRevision != 5 {
		t.Fatalf("/api/v1/meta drive revisions = {%d %d %d}, want {6 4 5}",
			meta.DriveProtocolRevision, meta.MinDriveProtocolRevision, meta.WarnDriveProtocolRevision)
	}

	// 2. Stale mobile header (rev 1 < mobile min 2) returns 426 with mobile's min only.
	mobResp, mobBody := doJSONReq(t, ti, http.MethodGet, "/api/v1/me", nil, nil, map[string]string{
		httpapi.HeaderMobileProtocolRevision: "1",
	})
	assertAccountStatus(t, mobResp, mobBody, http.StatusUpgradeRequired, httpapi.CodeAppTooOld)
	if cc := mobResp.Header.Get("Cache-Control"); cc != "no-store" {
		t.Fatalf("mobile 426 Cache-Control = %q, want no-store", cc)
	}
	var mobMap map[string]any
	if err := json.Unmarshal(mobBody, &mobMap); err != nil {
		t.Fatalf("decode mobile 426 body: %v (%s)", err, mobBody)
	}
	if mobMap["min_mobile_protocol_revision"] != float64(2) {
		t.Fatalf("mobile 426 min_mobile_protocol_revision = %v, want 2 (body=%s)", mobMap["min_mobile_protocol_revision"], mobBody)
	}
	if _, hasDriveMin := mobMap["min_drive_protocol_revision"]; hasDriveMin {
		t.Fatalf("mobile 426 unexpectedly included min_drive_protocol_revision: %s", mobBody)
	}

	// 3. Stale Drive header (rev 3 < Drive min 4, though >= mobile min 2) returns 426 with Drive's min only.
	driveResp, driveBody := doJSONReq(t, ti, http.MethodGet, "/api/v1/me", nil, nil, map[string]string{
		httpapi.HeaderDriveProtocolRevision: "3",
	})
	assertAccountStatus(t, driveResp, driveBody, http.StatusUpgradeRequired, httpapi.CodeAppTooOld)
	if cc := driveResp.Header.Get("Cache-Control"); cc != "no-store" {
		t.Fatalf("drive 426 Cache-Control = %q, want no-store", cc)
	}
	var driveMap map[string]any
	if err := json.Unmarshal(driveBody, &driveMap); err != nil {
		t.Fatalf("decode drive 426 body: %v (%s)", err, driveBody)
	}
	if driveMap["min_drive_protocol_revision"] != float64(4) {
		t.Fatalf("drive 426 min_drive_protocol_revision = %v, want 4 (body=%s)", driveMap["min_drive_protocol_revision"], driveBody)
	}
	if _, hasMobileMin := driveMap["min_mobile_protocol_revision"]; hasMobileMin {
		t.Fatalf("drive 426 unexpectedly included min_mobile_protocol_revision: %s", driveBody)
	}

	// 4. Mobile rev 3 satisfies mobile min 2 (even though it is below Drive min 4)
	// and reaches authentication instead of returning 426.
	mobOKResp, mobOKBody := doJSONReq(t, ti, http.MethodGet, "/api/v1/me", nil, nil, map[string]string{
		httpapi.HeaderMobileProtocolRevision: "3",
	})
	assertAccountStatus(t, mobOKResp, mobOKBody, http.StatusUnauthorized, "unauthenticated")
}
