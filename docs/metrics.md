# Metrics and health checks

Outpost can serve Prometheus metrics on a separate port, and always answers
two health-check addresses on its main port. Neither shows anything about a
User, a Workspace, an email address or a file path.

## Health checks

On the main port, with no sign-in:

- `GET /healthz` answers `200` whenever the process is up.
- `GET /readyz` answers `200` once Outpost has finished starting and can serve
  requests, and `503` before that.

Point a load balancer or uptime monitor at `/readyz`.

The Admin **Overview** screen shows live health, the last 24 hours of load, and
Storage Backend status, and **Logs** shows a live log tail, with no extra setup.

## Turn on metrics

Metrics are off by default. Turn them on with two settings
([settings reference](configuration.md#prometheus-metrics)), then restart:

| Setting | Default | What it does |
| ------- | ------- | ------------ |
| `OUTPOST_METRICS_ENABLED` | `false` | Serve `/metrics` |
| `OUTPOST_METRICS_LISTEN_ADDR` | `127.0.0.1:9090` | Address the metrics port listens on |

The metrics have their own listener and are never served on the main port,
so they never pass through your reverse proxy. The listener has no sign-in:
keep it on a private address.

**Bare metal.** Add `OUTPOST_METRICS_ENABLED=true` to
`/etc/outpost/outpost.env` and restart. Prometheus on the same machine scrapes
`127.0.0.1:9090`.

**Docker Compose.** Inside a container, `127.0.0.1` is the container itself.
Add these under `environment:` in the `outpost` service, and run Prometheus in
the same Compose network:

```yaml
      OUTPOST_METRICS_ENABLED: "true"
      OUTPOST_METRICS_LISTEN_ADDR: ":9090"
```

Do not publish port 9090 to the internet.

A Prometheus scrape job:

```yaml
scrape_configs:
  - job_name: outpost
    static_configs:
      - targets: ["outpost:9090"]   # or 127.0.0.1:9090 on bare metal
```

## What is exported

| Metric | What it tells you |
| ------ | ----------------- |
| `outpost_build_info{version}` | The running version (always 1) |
| `outpost_ready` | 1 when ready to serve, 0 while starting |
| `outpost_uptime_seconds` | Time since start |
| `outpost_http_requests_total{status_class}` | Responses served, by `2xx`, `4xx`, `5xx` and so on |
| `outpost_http_request_bytes_total` | Request body bytes received |
| `outpost_http_response_bytes_total` | Response body bytes sent |
| `outpost_sync_items_total{pillar}` | Items processed by background sync, per area |
| `outpost_sync_errors_total` | Background sync errors |
| `outpost_process_cpu_seconds_total` | Processor time used |
| `outpost_process_cpu_utilization_ratio` | Processor use from 0 to 1, across all cores |
| `outpost_process_resident_memory_bytes` | Memory in use |
| `outpost_go_heap_alloc_bytes` | Go heap memory in use |
| `outpost_go_goroutines` | Go goroutines running |
| `outpost_database_bytes` | Database size on disk |
| `outpost_backups_bytes` | Size of everything in `backups/` |
| `outpost_local_storage_available` | 1 when free-space figures for local storage can be read |
| `outpost_local_storage_free_bytes` | Free space on local storage |
| `outpost_local_storage_total_bytes` | Size of local storage |
| `outpost_job_queue_jobs{queue,state}` | Background jobs per queue, by `queued`, `running`, `succeeded`, `failed` and `cancelled` |

Counters start from zero when Outpost restarts.

## Alerts worth setting

- `outpost_ready == 0` for more than a few minutes, or the scrape failing.
- `outpost_local_storage_free_bytes / outpost_local_storage_total_bytes < 0.1`
  (less than 10% of the disk free).
- `delta(outpost_job_queue_jobs{state="failed"}[1h]) > 0` (new failed
  background jobs in the last hour). The Admin **Background jobs**
  screen shows what failed, with **Retry**, **Clear**, and **Export failed**.
- `rate(outpost_http_requests_total{status_class="5xx"}[5m]) > 0`.
