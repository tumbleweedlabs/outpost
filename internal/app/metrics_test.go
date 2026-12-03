package app_test

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"testing/fstest"
	"time"

	"github.com/prometheus/client_golang/prometheus/testutil/promlint"
	dto "github.com/prometheus/client_model/go"
	"github.com/prometheus/common/expfmt"
	"github.com/prometheus/common/model"

	"github.com/tumbleweedlabs/outpost/internal/config"
	"github.com/tumbleweedlabs/outpost/internal/jobs"
	"github.com/tumbleweedlabs/outpost/internal/system"
	"github.com/tumbleweedlabs/outpost/internal/testutil"
	"github.com/tumbleweedlabs/outpost/internal/version"
)

func init() {
	registerAdminContentCheck("prometheus_metrics", func(t *testing.T, f adminContentFixture) []byte {
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(http.MethodGet, "/metrics", nil)
		f.ti.Instance.MetricsHandler().ServeHTTP(rec, req)
		if rec.Code != http.StatusOK {
			t.Fatalf("MetricsHandler GET /metrics status = %d, want 200: %s", rec.Code, rec.Body.String())
		}
		body := rec.Body.Bytes()
		families := parsePrometheusText(t, body)
		if _, ok := families["outpost_http_requests_total"]; !ok {
			t.Fatalf("expected outpost_http_requests_total in metrics output:\n%s", body)
		}
		if _, ok := families["outpost_job_queue_jobs"]; !ok {
			t.Fatalf("expected outpost_job_queue_jobs in metrics output:\n%s", body)
		}
		assertPrometheusLabelsAllowlisted(t, families)
		return body
	})
}

func parsePrometheusText(t *testing.T, body []byte) map[string]*dto.MetricFamily {
	t.Helper()
	parser := expfmt.NewTextParser(model.UTF8Validation)
	families, err := parser.TextToMetricFamilies(bytes.NewReader(body))
	if err != nil {
		t.Fatalf("parse Prometheus exposition text: %v\n%s", err, body)
	}
	return families
}

func assertPrometheusLabelsAllowlisted(t *testing.T, families map[string]*dto.MetricFamily) {
	t.Helper()
	allowed := map[string]bool{
		"version":      true,
		"status_class": true,
		"pillar":       true,
		"queue":        true,
		"state":        true,
	}
	for name, mf := range families {
		for _, m := range mf.GetMetric() {
			for _, lp := range m.GetLabel() {
				if !allowed[lp.GetName()] {
					t.Errorf("metric %q emitted disallowed label %q=%q", name, lp.GetName(), lp.GetValue())
				}
			}
		}
	}
}

func findMetricValue(t *testing.T, families map[string]*dto.MetricFamily, name string, labels map[string]string) float64 {
	t.Helper()
	mf, ok := families[name]
	if !ok {
		t.Fatalf("missing metric family %q", name)
	}
	for _, m := range mf.GetMetric() {
		if len(m.GetLabel()) != len(labels) {
			continue
		}
		match := true
		for _, lp := range m.GetLabel() {
			if labels[lp.GetName()] != lp.GetValue() {
				match = false
				break
			}
		}
		if !match {
			continue
		}
		switch mf.GetType() {
		case dto.MetricType_COUNTER:
			return m.GetCounter().GetValue()
		case dto.MetricType_GAUGE:
			return m.GetGauge().GetValue()
		default:
			t.Fatalf("unsupported metric type %v for %q", mf.GetType(), name)
		}
	}
	t.Fatalf("metric %q with labels %v not found", name, labels)
	return 0
}

func scrapeInstanceMetrics(t *testing.T, ti *testutil.TestInstance) []byte {
	t.Helper()
	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/metrics", nil)
	ti.Instance.MetricsHandler().ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("MetricsHandler status = %d, want 200: %s", rec.Code, rec.Body.String())
	}
	return rec.Body.Bytes()
}

func TestPrometheusMetricsMainPortReturns404(t *testing.T) {
	t.Parallel()

	spaFS := fstest.MapFS{
		"index.html": {Data: []byte("<!doctype html><html><body>Outpost SPA</body></html>")},
	}

	for _, enabled := range []string{"false", "true"} {
		t.Run("metrics_enabled_"+enabled, func(t *testing.T) {
			t.Parallel()
			ti := testutil.NewTestInstance(t,
				testutil.WithStaticFS(spaFS),
				testutil.WithEnv(map[string]string{
					"OUTPOST_METRICS_ENABLED": enabled,
				}),
			)

			// Verify SPA deep-link fallback is active on normal unknown paths.
			spaResp, err := ti.Client.Get(ti.URL + "/settings/profile")
			if err != nil {
				t.Fatalf("GET /settings/profile: %v", err)
			}
			spaBody, _ := io.ReadAll(spaResp.Body)
			spaResp.Body.Close()
			if spaResp.StatusCode != http.StatusOK || !strings.Contains(string(spaBody), "Outpost SPA") {
				t.Fatalf("SPA fallback broken: status=%d body=%q", spaResp.StatusCode, spaBody)
			}

			// /metrics must NEVER fall back to SPA HTML or expose metrics on the main port.
			cases := []struct {
				method string
				path   string
			}{
				{http.MethodGet, "/metrics"},
				{http.MethodHead, "/metrics"},
				{http.MethodPost, "/metrics"},
				{http.MethodGet, "/metrics/"},
				{http.MethodGet, "/metrics/extra"},
				{http.MethodGet, "//metrics"},
			}
			for _, tc := range cases {
				req, err := http.NewRequestWithContext(t.Context(), tc.method, ti.URL+tc.path, nil)
				if err != nil {
					t.Fatalf("new request %s %s: %v", tc.method, tc.path, err)
				}
				resp, err := ti.Client.Do(req)
				if err != nil {
					t.Fatalf("%s %s: %v", tc.method, tc.path, err)
				}
				body, _ := io.ReadAll(resp.Body)
				resp.Body.Close()
				if resp.StatusCode != http.StatusNotFound {
					t.Errorf("%s %s on main port status = %d, want 404 (body=%q)", tc.method, tc.path, resp.StatusCode, body)
				}
				if strings.Contains(string(body), "Outpost SPA") || strings.Contains(string(body), "outpost_http_requests_total") {
					t.Errorf("%s %s leaked SPA or metrics body: %q", tc.method, tc.path, body)
				}
			}
		})
	}
}

func TestPrometheusMetricsHandlerTotalsGaugesAndJobQueues(t *testing.T) {
	t.Parallel()

	// Default configuration keeps metrics disabled on 127.0.0.1:9090.
	defaultTI := testutil.NewTestInstance(t)
	if defaultTI.Instance.Config().Metrics.Enabled {
		t.Fatalf("default Metrics.Enabled = true, want false")
	}
	if got := defaultTI.Instance.Config().Metrics.ListenAddr; got != config.DefaultMetricsListenAddr {
		t.Fatalf("default Metrics.ListenAddr = %q, want %q", got, config.DefaultMetricsListenAddr)
	}

	// Deterministic job lifecycle channels (no sleeps).
	runningStarted := make(chan struct{})
	runningRelease := make(chan struct{})
	t.Cleanup(func() {
		select {
		case <-runningRelease:
		default:
			close(runningRelease)
		}
	})

	f := newIsolationFixture(t,
		testutil.WithEnv(map[string]string{
			"OUTPOST_METRICS_ENABLED": "true",
		}),
		testutil.WithJobRegistrar(func(m *jobs.Manager) error {
			if err := m.Register("test.metrics_fail", jobs.PoolIO, func(context.Context, jobs.RunContext) error {
				return errors.New("simulated metrics test failure")
			}); err != nil {
				return err
			}
			if err := m.Register("test.metrics_hold", jobs.PoolIO, func(ctx context.Context, _ jobs.RunContext) error {
				select {
				case <-runningStarted:
				default:
					close(runningStarted)
				}
				select {
				case <-runningRelease:
					return nil
				case <-ctx.Done():
					return ctx.Err()
				}
			}); err != nil {
				return err
			}
			return m.Register("test.metrics_ok", jobs.PoolMaintenance, func(context.Context, jobs.RunContext) error {
				return nil
			})
		}),
	)

	// Subscribe to Admin stream so we wait on observable job.updated events.
	streamCtx, cancelStream := context.WithCancel(t.Context())
	defer cancelStream()
	streamResp, reader := openSSEWithCookie(t, f.ti, streamCtx, adminEventsPath, f.adminCookie)
	defer streamResp.Body.Close()

	// 1. Enqueue one queued (future), one failing, one running, and one succeeding job.
	_, err := f.ti.Jobs.Enqueue(t.Context(), jobs.EnqueueInput{
		WorkspaceID: f.alice.WorkspaceID,
		Pool:        jobs.PoolIO,
		Kind:        "test.metrics_ok",
		RunAt:       f.ti.Clock.Now().Add(time.Hour),
	})
	if err != nil {
		t.Fatalf("enqueue future io job: %v", err)
	}
	failJob, err := f.ti.Jobs.Enqueue(t.Context(), jobs.EnqueueInput{
		WorkspaceID: f.alice.WorkspaceID,
		Pool:        jobs.PoolIO,
		Kind:        "test.metrics_fail",
		MaxAttempts: 1,
	})
	if err != nil {
		t.Fatalf("enqueue failing io job: %v", err)
	}
	waitForAdminJobEvent(t, reader, failJob.ID, "failed")

	okJob, err := f.ti.Jobs.Enqueue(t.Context(), jobs.EnqueueInput{
		WorkspaceID: f.alice.WorkspaceID,
		Pool:        jobs.PoolMaintenance,
		Kind:        "test.metrics_ok",
		MaxAttempts: 1,
	})
	if err != nil {
		t.Fatalf("enqueue ok maintenance job: %v", err)
	}
	waitForAdminJobEvent(t, reader, okJob.ID, "succeeded")

	holdJob, err := f.ti.Jobs.Enqueue(t.Context(), jobs.EnqueueInput{
		WorkspaceID: f.alice.WorkspaceID,
		Pool:        jobs.PoolIO,
		Kind:        "test.metrics_hold",
		MaxAttempts: 1,
	})
	if err != nil {
		t.Fatalf("enqueue running io job: %v", err)
	}
	<-runningStarted
	waitForAdminJobEvent(t, reader, holdJob.ID, "running")

	// Close the Admin SSE stream before comparing HTTP byte totals so concurrent
	// SSE frame writes cannot race between the scrape and Totals() snapshots.
	cancelStream()
	streamResp.Body.Close()

	// 2. Generate observable HTTP traffic and sync counters on the main port.
	resp, _ := doJSONReq(t, f.ti, http.MethodGet, "/api/v1/does-not-exist-metrics-probe", nil, f.adminCookie, nil)
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("probe 404 status = %d, want 404", resp.StatusCode)
	}
	f.ti.Instance.SystemSampler().Counters().AddSyncItems(system.SyncPillarMail, 5)
	f.ti.Instance.SystemSampler().Counters().AddSyncErrors(2)

	// 3. Scrape the standalone MetricsHandler directly (no second port opened),
	// bracketing Totals() before and after to stay immune to concurrent activity.
	totalsBefore := f.ti.Instance.SystemSampler().Totals()
	raw := scrapeInstanceMetrics(t, f.ti)
	totalsAfter := f.ti.Instance.SystemSampler().Totals()

	problems, err := promlint.New(bytes.NewReader(raw)).Lint()
	if err != nil {
		t.Fatalf("promlint error: %v", err)
	}
	if len(problems) > 0 {
		t.Fatalf("promlint reported issues: %+v\n%s", problems, raw)
	}

	families := parsePrometheusText(t, raw)
	assertPrometheusLabelsAllowlisted(t, families)

	// Compare Prometheus totals against the sampler totals the System screen reads.
	latest, ok := f.ti.Instance.SystemSampler().Latest()
	if !ok {
		t.Fatal("expected start-up reading in SystemSampler")
	}

	if got := findMetricValue(t, families, "outpost_build_info", map[string]string{"version": version.ServerVersion}); got != 1 {
		t.Errorf("outpost_build_info = %v, want 1", got)
	}
	if got := findMetricValue(t, families, "outpost_ready", nil); got != 1 {
		t.Errorf("outpost_ready = %v, want 1", got)
	}
	if got := findMetricValue(t, families, "outpost_http_requests_total", map[string]string{"status_class": "2xx"}); got < float64(totalsBefore.Requests2xx) || got > float64(totalsAfter.Requests2xx) || got == 0 {
		t.Errorf("outpost_http_requests_total{2xx} = %v, want within [%d, %d] (>0)", got, totalsBefore.Requests2xx, totalsAfter.Requests2xx)
	}
	if got := findMetricValue(t, families, "outpost_http_requests_total", map[string]string{"status_class": "4xx"}); got < float64(totalsBefore.Requests4xx) || got > float64(totalsAfter.Requests4xx) || got == 0 {
		t.Errorf("outpost_http_requests_total{4xx} = %v, want within [%d, %d] (>0)", got, totalsBefore.Requests4xx, totalsAfter.Requests4xx)
	}
	if got := findMetricValue(t, families, "outpost_http_response_bytes_total", nil); got < float64(totalsBefore.BytesOut) || got > float64(totalsAfter.BytesOut) || got == 0 {
		t.Errorf("outpost_http_response_bytes_total = %v, want within [%d, %d] (>0)", got, totalsBefore.BytesOut, totalsAfter.BytesOut)
	}
	if got := findMetricValue(t, families, "outpost_sync_items_total", map[string]string{"pillar": "mail"}); got < float64(totalsBefore.SyncMailItems) || got > float64(totalsAfter.SyncMailItems) || got < 5 {
		t.Errorf("outpost_sync_items_total{mail} = %v, want within [%d, %d] (>=5)", got, totalsBefore.SyncMailItems, totalsAfter.SyncMailItems)
	}
	if got := findMetricValue(t, families, "outpost_sync_errors_total", nil); got < float64(totalsBefore.SyncErrors) || got > float64(totalsAfter.SyncErrors) || got < 2 {
		t.Errorf("outpost_sync_errors_total = %v, want within [%d, %d] (>=2)", got, totalsBefore.SyncErrors, totalsAfter.SyncErrors)
	}
	if got := findMetricValue(t, families, "outpost_database_bytes", nil); got != float64(latest.DatabaseBytes) || got <= 0 {
		t.Errorf("outpost_database_bytes = %v, want %d (>0)", got, latest.DatabaseBytes)
	}
	if got := findMetricValue(t, families, "outpost_go_goroutines", nil); got != float64(latest.Goroutines) || got <= 0 {
		t.Errorf("outpost_go_goroutines = %v, want %d (>0)", got, latest.Goroutines)
	}

	// Verify job queue depths match live QueueCounts.
	if got := findMetricValue(t, families, "outpost_job_queue_jobs", map[string]string{"queue": "io", "state": "queued"}); got < 1 {
		t.Errorf("io queued jobs = %v, want >= 1", got)
	}
	if got := findMetricValue(t, families, "outpost_job_queue_jobs", map[string]string{"queue": "io", "state": "running"}); got < 1 {
		t.Errorf("io running jobs = %v, want >= 1", got)
	}
	if got := findMetricValue(t, families, "outpost_job_queue_jobs", map[string]string{"queue": "io", "state": "failed"}); got < 1 {
		t.Errorf("io failed jobs = %v, want >= 1", got)
	}
	if got := findMetricValue(t, families, "outpost_job_queue_jobs", map[string]string{"queue": "maintenance", "state": "succeeded"}); got < 1 {
		t.Errorf("maintenance succeeded jobs = %v, want >= 1", got)
	}

	// Scraping the standalone metrics handler must NOT increment the main HTTP request counters.
	totalsBeforeScrape := f.ti.Instance.SystemSampler().Totals()
	_ = scrapeInstanceMetrics(t, f.ti)
	totalsAfterScrape := f.ti.Instance.SystemSampler().Totals()
	if totalsAfterScrape.Requests2xx != totalsBeforeScrape.Requests2xx {
		t.Errorf("scraping MetricsHandler incremented main HTTP 2xx counter from %d to %d", totalsBeforeScrape.Requests2xx, totalsAfterScrape.Requests2xx)
	}

	// Release the held running job so shutdown completes promptly.
	close(runningRelease)
}
