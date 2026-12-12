# Host-Side Updater Patterns Across Docker Compose, Coolify v4, and Hardened systemd

Research for [Wayfinder issue #788](https://github.com/tumbleweedlabs/outpost/issues/788) (parent map [#787](https://github.com/tumbleweedlabs/outpost/issues/787)).

Every factual claim below is grounded in primary documentation, upstream source code, or Outpost's own deployment files (`deploy/docker-compose.yml`, `deploy/systemd/outpost.service`, `.github/workflows/release.yml`, `.github/workflows/publish-release.yml`, `scripts/vps-backup`, `scripts/ghcr-manifest`, `Dockerfile`, and `docs/upgrade.md`).

---

## Executive Summary & Recommendations for Outpost

| Deployment mode | Recommended updater architecture | Why |
| --- | --- | --- |
| **Docker Compose** (`deploy/docker-compose.yml`) | **Host-side narrow updater daemon/helper** (preferred) or **opt-in sibling updater container** with a fixed Compose project/service allowlist, talking to Outpost over a shared Unix socket (or loopback) and writing durable status JSON on the shared `outpost-data` volume. Never mount `/var/run/docker.sock` into the `outpost` container, and do not rely on a generic HTTP socket proxy with `CONTAINERS=1` + `POST=1`. | Any process that can call `POST /containers/create` via `docker.sock` or a socket proxy can mount `/` and gain host root. A small, single-purpose helper that accepts only a target release version (not arbitrary image names, mounts, or Docker API calls) enforces a real security boundary and survives `outpost` container recreation. |
| **Bare-metal systemd** (`deploy/systemd/outpost.service`) | **Socket-activated root helper unit** (`outpost-updater.socket` + `outpost-updater.service`) listening on a Unix domain socket (`SocketUser=outpost`, `SocketMode=0600`), verifying peer UID via `SO_PEERCRED`, staging & verifying the release archive independently, atomically replacing `/usr/local/bin/outpost` via `rename(2)`, restarting `outpost.service`, checking health, and rolling back on failure. | Keeps `outpost.service` fully sandboxed (`User=outpost`, `ProtectSystem=strict`, `NoNewPrivileges=true`, `CapabilityBoundingSet=`). Avoids polkit/sudoers sprawl and `inotify` race conditions in `systemd.path` request files. |
| **Coolify v4 VPS** | **Check-and-notify by default**; if one-click updates are enabled for Coolify, drive updates **through Coolify's REST API** (`PATCH /api/v1/applications/{uuid}` + `POST /api/v1/deploy`), never by recreating a Coolify-managed container behind Coolify's back. Require `is_consistent_container_name_enabled` (or stop-before-deploy) because Outpost locks its data directory and cannot run two containers concurrently on one volume. | Recreating a Coolify-managed container outside Coolify causes database/UI tag drift, risks breaking Traefik/Caddy dynamic labels and networks, and gets overwritten on the next Coolify redeploy. Coolify v4's `docker_registry_image_tag` supports both release tags and `sha256-<hex>` digest pins, but Coolify API tokens are team-scoped (not per-app), so tokens belong only in a host-side helper or opt-in operator config, never casually inside a broad team. |
| **Artifact verification** | Host helper resolves target tag directly from GitHub Releases + GHCR (hardcoded repo `tumbleweedlabs/outpost`), pins container pulls to `ghcr.io/tumbleweedlabs/outpost@sha256:<digest>`, and verifies bare-metal tarballs against both `SHA256SUMS` and GitHub's `assets[].digest` (plus optional Sigstore/GitHub Artifact Attestations in CI). | A compromised Outpost web process can at worst request an official published release tag—never an arbitrary registry, fork, or tampered tarball. |
| **GitHub Releases polling** | Poll on a slow cadence (e.g., every 6–24 hours + manual check with cooldown), send `If-None-Match` (`ETag`), support an optional GitHub token, and use `/releases/latest` for Stable vs. `/releases?per_page=30` (filtered by `draft == false`) for Edge. | **Critical catch:** Unauthenticated `304 Not Modified` responses **still consume** the 60 req/hr/IP primary rate limit (verified against GitHub's docs and live API). Only authenticated `304` responses are free. |

---

## 1. Coolify v4 Container & Image Management

### How Coolify v4 tracks and deploys Docker image applications

In Coolify v4 (`coollabsio/coolify`, branch `v4.x`), an application using the `dockerimage` build pack stores two fields on the `Application` model: `docker_registry_image_name` and `docker_registry_image_tag` ([`ApplicationsController.php`](https://github.com/coollabsio/coolify/blob/v4.x/app/Http/Controllers/Api/ApplicationsController.php), [`ApplicationDeploymentJob.php`](https://github.com/coollabsio/coolify/blob/v4.x/app/Jobs/ApplicationDeploymentJob.php)).

Key verified behaviors from Coolify's source code and API reference:

1. **Tag and digest support (`sha256-<hex>` convention):**
   - `docker_registry_image_tag` is validated against `ValidationPatterns::DOCKER_IMAGE_TAG_PATTERN`, which allows up to 128 characters matching `[A-Za-z0-9_][A-Za-z0-9_.-]*` (or `${VAR}` substitutions) ([`ValidationPatterns.php`](https://github.com/coollabsio/coolify/blob/v4.x/app/Support/ValidationPatterns.php)).
   - In `ApplicationDeploymentJob::deploy_dockerimage_buildpack()` and `generate_image_names()`, Coolify explicitly checks `startsWith('sha256-')`: if `docker_registry_image_tag` is set to `sha256-<64-hex-chars>`, Coolify converts it to `<docker_registry_image_name>@sha256:<64-hex-chars>` in the generated Compose file; otherwise it uses `<docker_registry_image_name>:<docker_registry_image_tag>` ([`ApplicationDeploymentJob.php`](https://github.com/coollabsio/coolify/blob/v4.x/app/Jobs/ApplicationDeploymentJob.php)).
   - That means Coolify v4 **can** deploy an immutable digest pin via the API by passing `"docker_registry_image_tag": "sha256-<digest-hex>"` (using a hyphen rather than `@sha256:` so it passes tag validation).

2. **REST API endpoints and required token abilities:**
   Coolify exposes the following routes under `/api/v1` ([`routes/api.php`](https://github.com/coollabsio/coolify/blob/v4.x/routes/api.php), [Coolify Authorization docs](https://coolify.io/docs/api-reference/authorization)):
   - `GET /api/v1/applications/{uuid}` (`read`) — read current `docker_registry_image_name`, `docker_registry_image_tag`, settings.
   - `PATCH /api/v1/applications/{uuid}` (`write`) — update `docker_registry_image_tag` (and optionally `instant_deploy: true`) ([Update Application by UUID](https://coolify.io/docs/api-reference/api/operations/update-application-by-uuid)).
     - *Nuance:* Passing `instant_deploy: true` in `PATCH` queues a deployment internally, but the response body returns only `{"uuid": "<application_uuid>"}` — it does **not** return the `deployment_uuid` ([`ApplicationsController.php`](https://github.com/coollabsio/coolify/blob/v4.x/app/Http/Controllers/Api/ApplicationsController.php)).
   - `POST /api/v1/deploy` (`deploy`) — trigger a deployment by `uuid` or `tag` (query string or JSON body), returning the queued `deployment_uuid` ([Deploy by Tag or UUID](https://coolify.io/docs/api-reference/api/operations/deploy-by-tag-or-uuid)). Note: `GET /api/v1/deploy` is explicitly rejected (`OtherController::post_required`, HTTP 405), matching the comment already in Outpost's `.github/workflows/publish-release.yml`.
   - `GET /api/v1/deployments/{uuid}` (`read`) — poll deployment status (`queued`, `in_progress`, `finished`, `failed`) and logs ([Get Deployment by UUID](https://coolify.io/docs/api-reference/api/operations/get-deployment-by-uuid)).
   - **Token scope trade-off:** Coolify API tokens carry coarse abilities (`read`, `read:sensitive`, `write`, `deploy`, `delete`, `root`) scoped to the **Coolify team**, not to a single application ([Coolify Authorization docs](https://coolify.io/docs/api-reference/authorization)). A token with `write` + `deploy` + `read` can modify or redeploy any resource in that team unless the operator puts Outpost in its own dedicated Coolify team.

3. **Rolling updates vs. Outpost's data-directory lock (critical interaction):**
   - For `dockerimage` applications, Coolify runs `rolling_update()` by default ([Coolify Rolling Updates docs](https://coolify.io/docs/knowledge-base/rolling-updates), [`ApplicationDeploymentJob.php`](https://github.com/coollabsio/coolify/blob/v4.x/app/Jobs/ApplicationDeploymentJob.php)).
   - Unless `ports_mappings_array` is non-empty, `is_consistent_container_name_enabled` is true, or a custom `--ip`/`--ip6` flag is set, Coolify **starts the new container first** (`start_by_compose_file()`), runs its health check, waits for proxy routing, and **only then stops the old container** (`stop_running_container()`).
   - Outpost holds an exclusive lock on its data directory (`docs/upgrade.md`: *"Outpost locks its data directory, so two containers can never run on the same volume"*). If Coolify runs a rolling update against a running Outpost container sharing the same persistent volume, the new container will fail to acquire the lock and fail its health check.
   - This is why `.github/workflows/publish-release.yml` currently stops the old container via `scripts/vps-backup backup` *before* hitting Coolify's deploy webhook, and why any Coolify API-driven update either needs `is_consistent_container_name_enabled = true` on the Outpost app or must stop the container during the pre-update backup step first.

### What happens if a host-side Docker helper swaps a Coolify-managed container outside Coolify

During deployment, Coolify generates a per-deployment `docker-compose.yaml` on disk, assigns a deployment-scoped container name (`generateApplicationContainerName`, e.g., `<uuid>-<timestamp>` unless consistent naming is enabled), joins Coolify's external Docker network, and attaches `coolify.managed=true`, `coolify.applicationId=...`, and reverse-proxy routing labels (`traefik.enable=true`, `traefik.http.routers.*`, `traefik.http.services.*`, or Caddy labels) ([Coolify Traefik Overview](https://coolify.io/docs/knowledge-base/proxy/traefik/overview), [`ApplicationDeploymentJob.php`](https://github.com/coollabsio/coolify/blob/v4.x/app/Jobs/ApplicationDeploymentJob.php)).

Swapping or recreating that container directly through the Docker Engine outside Coolify causes four concrete problems:
1. **Control-plane drift and silent reversion:** Coolify's PostgreSQL database still records the old `docker_registry_image_tag` (and old deployment record). The Coolify dashboard shows stale metadata, and any subsequent "Restart", "Redeploy", or environment variable change in Coolify regenerates `docker-compose.yaml` from Coolify's database and **silently downgrades** Outpost back to the old tag (which can crash against an already-migrated SQLite schema).
2. **Proxy routing breakage:** If the replacement container misses any Coolify-generated Traefik/Caddy labels, network aliases, or the `coolify` network attachment, `coolify-proxy` stops routing traffic to Outpost (502/404) or loses TLS router mappings.
3. **Container-name / cleanup collisions:** Coolify tracks active containers by `coolify.managed=true` and `coolify.applicationId` labels and cleans up containers whose names do not match its recorded deployment container name. A container created outside Coolify with a different name or missing labels can either be ignored by Coolify status checks (marking the app `Exited`) or torn down during the next Coolify action.
4. **Conflicting backup/restart ownership:** If Coolify's auto-restart or health monitor restarts the old container while an external helper is backing up or restoring the volume, two containers can race on `/var/lib/outpost`.

### Concrete recommendation for Coolify v4

- **Default mode (safest, zero blast radius):** Check-and-notify in Outpost's Admin UI, displaying the new version, release notes, and copy-paste instructions (or a deep link to update the tag in Coolify). No Coolify credentials stored anywhere on the host.
- **Optional one-click Coolify adapter (for operators who want it):** Have the external host helper (not the `outpost` container) perform: (1) local volume backup + stop container (reusing the `scripts/vps-backup` pattern so the volume lock is released and a clean SQLite backup exists), (2) `PATCH /api/v1/applications/{uuid}` setting `docker_registry_image_tag` to `sha256-<verified-digest>` (or the release tag), (3) `POST /api/v1/deploy` with `uuid` and poll `GET /api/v1/deployments/{deployment_uuid}` + Outpost's `/api/v1/meta`, and (4) on failure, restore the backup and `PATCH` + `POST /api/v1/deploy` back to the previous tag/digest. Document putting Outpost in a dedicated Coolify team so the `read` + `write` + `deploy` token cannot touch unrelated apps.

---

## 2. Docker Compose Minimal-Privilege Companion / Host Updater Patterns

### Why mounting `/var/run/docker.sock` into `outpost` — or exposing `POST /containers/create` via a socket proxy — is root-equivalent

Docker's official security documentation explicitly states that access to the Docker daemon socket (`/var/run/docker.sock`) is **equivalent to root access on the host** ([Docker Engine Security — Docker daemon attack surface](https://docs.docker.com/engine/security/#docker-daemon-attack-surface), [Protect the Docker daemon socket](https://docs.docker.com/engine/security/protect-access/)). Because `dockerd` runs as root (unless configured in [Rootless mode](https://docs.docker.com/engine/security/rootless/)), any client that can create and start containers can specify `HostConfig.Binds: ["/:/host"]`, `Privileged: true`, or `PidMode: "host"` and gain full host root immediately.

Outpost's `deploy/docker-compose.yml` deliberately hardens the `outpost` container (`USER 10001:10001`, `cap_drop: [ALL]`, `security_opt: [no-new-privileges:true]`, private bridge network only). Mounting `/var/run/docker.sock` directly into `outpost` would completely undo that isolation.

**Important caveat about generic Docker socket proxies (`Tecnativa/docker-socket-proxy`, `wollomatic/socket-proxy`):**
- Generic HTTP socket proxies filter by **HTTP method and URL path** ([`Tecnativa/docker-socket-proxy`](https://github.com/Tecnativa/docker-socket-proxy), [`wollomatic/socket-proxy`](https://github.com/wollomatic/socket-proxy)).
- To pull an image and recreate a container via the Docker Engine API, a client requires `POST /images/create`, `POST /containers/create`, `POST /containers/{id}/stop`, `POST /containers/{id}/start`, and `DELETE /containers/{id}` — i.e., `CONTAINERS=1`, `IMAGES=1`, and `POST=1`.
- Neither HAProxy-based path filtering nor regex URL allowlists inspect or enforce the JSON body of `POST /containers/create`. Once a container can call `POST /containers/create` + `POST /containers/{id}/start`, a compromised `outpost` web process can still pass `Binds: ["/:/host"]` and escape to host root.
- Therefore, **a generic Docker socket proxy does NOT establish a real privilege boundary for container updates** — it only helps for read-only consumers (like Traefik or metrics collectors with `POST=0`).

### Proven minimal-privilege patterns compared

| Pattern | How it works | Security boundary | Compose drift & volume handling | Install friction |
| --- | --- | --- | --- | --- |
| **A. Narrow host-side updater daemon/CLI (e.g., `outpost-updater` systemd unit on host)** | Runs on the host outside the `outpost` container; owns access to `docker compose` (in the operator's stack directory) or the Docker socket. Exposes a minimal Unix socket mounted into `outpost` (e.g., `/run/outpost-updater/updater.sock`). Accepts **only** `{"action": "update", "target_tag": "v1.2.3"}` (validated strictly against official GitHub Releases + GHCR). | **Strongest.** Even full RCE inside the `outpost` container can only ask the helper to check status or trigger an update to an official, verified `tumbleweedlabs/outpost` release. Cannot supply arbitrary image names, volumes, env vars, or Docker API payloads. | **Cleanest.** Helper can update `OUTPOST_IMAGE` in `.env` (or override file) and run `docker compose pull outpost && docker compose up -d outpost`, keeping Compose project labels (`com.docker.compose.project`), networks, and volumes 100% consistent ([`docker compose pull`](https://docs.docker.com/reference/cli/docker/compose/pull/), [`docker compose up`](https://docs.docker.com/reference/cli/docker/compose/up/)). | Requires installing a small host binary/unit alongside `deploy/docker-compose.yml` (one-line installer or optional step). |
| **B. Narrow sibling updater container in Compose (`outpost-updater` service)** | A tiny static Go container (no web exposure, no internet-facing ports, scratch/distroless image) added as an optional Compose profile/service. Mounts `/var/run/docker.sock` ONLY into `outpost-updater` (never into `outpost`), plus a shared Unix socket volume with `outpost` and read-only access to the `outpost-data` volume (or runs backup via `docker exec` / temporary container). | **Good (two-layer boundary).** `outpost` still has zero Docker socket access; it only sends `{target_tag}` over the narrow IPC protocol to `outpost-updater`. The helper container itself still holds `docker.sock`, so its attack surface must stay tiny (minimal HTTP/JSON parser over Unix socket, strict allowlist of target container by `com.docker.compose.project` + `com.docker.compose.service=outpost`, hardcoded repo `ghcr.io/tumbleweedlabs/outpost`). | **Watch out for Compose drift:** If the sibling container recreates `outpost` via raw Docker Engine API (cloning `docker inspect` config and swapping only `Config.Image`), the stack's `.env` file on the host is not updated unless the stack directory is also bind-mounted. Next manual `docker compose up -d` could revert to the old `OUTPOST_IMAGE` in `.env` unless `.env` stays on a moving tag or is updated too. | **Lowest friction for Docker-only users** — pure `docker compose` without host systemd setup. |
| **C. Docker socket proxy (`CONTAINERS=1 POST=1`) directly attached to `outpost`** | Outpost calls Docker Engine API through a socket proxy. | **Broken boundary.** `POST /containers/create` allows arbitrary bind mounts and host root escalation. | Same Compose `.env` drift risk. | Extra container for no real security gain. |

### Surviving container recreation to stream live progress back to the browser

When `outpost` is stopped and recreated during an update ([Docker Compose lifecycle](https://docs.docker.com/compose/how-tos/lifecycle/)), **every TCP connection and SSE stream terminating in `outpost` drops**. Two complementary mechanisms let the Admin UI show continuous progress across the restart cleanly:

1. **Durable state file + helper status endpoint (source of truth):**
   - The updater helper (whether host-side or sibling container) **stays alive while `outpost` is recreated**.
   - It writes structured progress state atomically (`temp` + `rename`) to a small status file on the shared `outpost-data` volume (e.g., `/var/lib/outpost/.updater/status.json`: `job_id`, `phase`, `from_version`, `to_version`, `target_digest`, `backup_path`, `started_at`, `updated_at`, `error`, `rolled_back`) **and** serves the same state over its Unix IPC socket.
   - Before stopping `outpost`, Outpost can return the accepted `job_id` and broadcast a brief SSE "updating/reconnecting" event to active browser tabs.
2. **Browser reconnection during the ~5–30s restart window:**
   - **Option 1 (simplest, zero proxy changes):** The Admin UI holds the active `job_id` in memory / `sessionStorage`, shows the "Applying update — restarting Outpost..." phase immediately when `outpost` stops (Caddy returns `502`/`503` briefly), and polls `GET /api/v1/admin/updates/status` with exponential backoff until the new `outpost` boots. Once the new (or rolled-back) `outpost` starts, it reads the updater helper's status over the Unix socket (or `status.json`) and immediately reports the final outcome (`succeeded`, `rolled_back`, or `failed`) plus the running version from `/api/v1/meta`.
   - **Option 2 (real-time phase streaming *during* the downtime):** If `Caddyfile` routes a dedicated narrow path (or Caddy stays up because `caddy` is a separate service in `deploy/docker-compose.yml`), Caddy can still serve a static/helper status endpoint *only if* authenticated with a short-lived signed job token issued by Outpost before shutdown. However, because `outpost` stops for only a few seconds (image pull + digest verification happen **before** stopping `outpost`!), Option 1 already gives live streaming during the long phases (pulling image, verifying digest, running online `outpost backup`) and only bridges a brief 3–15s restart gap with automatic reconnect!
   - **Key insight:** Do **all slow work before stopping `outpost`** — download/pull the image by digest, verify manifests/checksums, and run `outpost backup` (SQLite online backup) while `outpost` is still serving live progress SSE! That shrinks the actual offline window to container stop + start + DB migration + health check.

### Docker Compose label conventions to respect

Docker Compose automatically attaches canonical labels to every container it creates, including `com.docker.compose.project`, `com.docker.compose.service`, `com.docker.compose.project.working_dir`, and `com.docker.compose.project.config_files` ([Docker Compose lifecycle](https://docs.docker.com/compose/how-tos/lifecycle/), [`docker compose up`](https://docs.docker.com/reference/cli/docker/compose/up/)). The `com.docker.compose.*` prefix is reserved by Compose and cannot be manually overwritten in `compose.yaml`. A sibling helper container can use its own `com.docker.compose.project` label to locate **only** the `outpost` service container in the same Compose project — never touching other containers on the host.

---

## 3. Hardened systemd Binary-Swap Handoff Patterns

### Constraints in `deploy/systemd/outpost.service`

Outpost's reference systemd unit (`deploy/systemd/outpost.service`) is tightly sandboxed ([`systemd.exec(5)`](https://www.freedesktop.org/software/systemd/man/latest/systemd.exec.html)):
- Runs as unprivileged `User=outpost` / `Group=outpost` with `StateDirectory=outpost` (`/var/lib/outpost`, mode `0700`).
- `ProtectSystem=strict` mounts the entire filesystem read-only except explicitly allowed paths (`/var/lib/outpost`).
- `NoNewPrivileges=true`, `CapabilityBoundingSet=`, `AmbientCapabilities=`, `RestrictSUIDSGID=true`, `SystemCallFilter=@system-service ~@privileged` prevent the `outpost` process from using `sudo`, `setuid` helpers, or kernel capabilities.
- `RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX` **explicitly permits `AF_UNIX` sockets** — so `outpost` can already talk to a local Unix socket without relaxing address family restrictions!

### Comparing handoff mechanisms from `outpost.service` to a privileged helper

| Mechanism | How it works | Security & reliability trade-offs |
| --- | --- | --- |
| **1. Socket-activated helper unit (`outpost-updater.socket` + `outpost-updater.service`)** *(Recommended)* | systemd creates `/run/outpost-updater/control.sock` with `SocketUser=outpost`, `SocketGroup=outpost`, `SocketMode=0600` (and `DirectoryMode=0750`) ([`systemd.socket(5)`](https://www.freedesktop.org/software/systemd/man/latest/systemd.socket.html)). `outpost.service` connects over `AF_UNIX` (allowed by `RestrictAddressFamilies=AF_UNIX`). systemd launches `outpost-updater.service` on demand (zero idle RAM). The helper checks peer credentials via `getsockopt(fd, SOL_SOCKET, SO_PEERCRED, ...)` to confirm the caller's kernel-verified `ucred.uid` matches the `outpost` user ([`unix(7)`](https://man7.org/linux/man-pages/man7/unix.7.html)). Request/response and live progress stream cleanly over the socket. | **Best fit.** Zero idle daemon cost; kernel-enforced peer authentication (`SO_PEERCRED` cannot be spoofed by non-root); bidirectional structured JSON/HTTP responses (errors, phase updates, cancellation); no polling or race conditions; works with `ProtectSystem=strict` (connecting to an existing `AF_UNIX` socket in `/run/outpost-updater/` does not require writing to `/run`, only connect permission on the socket node). |
| **2. Path-activated unit (`systemd.path` watching a request file)** | `outpost` writes a JSON request into `/var/lib/outpost/updater-request.json`; `outpost-updater.path` uses `PathChanged=` (`IN_CLOSE_WRITE`) to start `outpost-updater.service` ([`systemd.path(5)`](https://www.freedesktop.org/software/systemd/man/latest/systemd.path.html)). | Simpler IPC setup, **but awkward for feedback and locking**: one-way fire-and-forget trigger (requires a second file for status polling), partial-write hazards unless written atomically via temp+rename, and systemd coalesces rapid `inotify` events while the service is active. |
| **3. Polkit rule (`org.freedesktop.systemd1.manage-units`)** | A `/etc/polkit-1/rules.d/*.rules` policy lets `User=outpost` call `systemctl restart outpost.service` over D-Bus without root. | **Insufficient on its own.** Polkit only lets `outpost` restart itself — it does **not** let `outpost` overwrite `/usr/local/bin/outpost` (blocked by `ProtectSystem=strict` and `root:root` ownership). Making `/usr/local/bin/outpost` writable by `User=outpost` would let a compromised `outpost` plant persistent arbitrary code in its own binary, defeating the whole privilege boundary. |

### Hardening the helper unit itself (`outpost-updater.service`)

Even though the helper must replace `/usr/local/bin/outpost` and restart `outpost.service`, it does **not** need unrestricted root:
- Use `ProtectSystem=strict` with narrow `ReadWritePaths=/usr/local/bin /var/lib/outpost` (or a dedicated `/var/lib/outpost/backups` + `/var/lib/outpost/.updater` directory).
- Keep `ProtectHome=true`, `PrivateTmp=true`, `PrivateDevices=true`, `ProtectKernelTunables=true`, `ProtectKernelModules=true`, `ProtectControlGroups=true`, `LockPersonality=true`, `RestrictNamespaces=true`.
- Keep `TimeoutStartSec=` generous enough for download + backup + migration + health check + rollback (e.g., `10min`), and configure `Type=oneshot` or an idle-exiting daemon (`Accept=no` on `.socket`) so two updates can never run concurrently.

### Atomic binary replacement on Linux (`rename(2)` and `ETXTBSY`)

1. **Why overwriting in place fails:** Opening an actively executing binary with `O_WRONLY` or `O_RDWR` fails on Linux with `ETXTBSY` ("Text file busy") ([`open(2)`](https://man7.org/linux/man-pages/man2/open.2.html)).
2. **Why `rename(2)` works cleanly and atomically:** Linux allows `rename(2)` to atomically replace a running executable's directory entry; the running `outpost` process continues executing from its now-unlinked inode until it exits, while the next `execve(2)` opens the new inode ([`rename(2)`](https://man7.org/linux/man-pages/man2/rename.2.html)).
3. **Exact safe sequence for `outpost-updater`:**
   - Download tarball + `SHA256SUMS` into a private staging directory **on the same filesystem as `/usr/local/bin`** (e.g., `/usr/local/bin/.outpost-staging-XXXXXX` or a temp file next to `/usr/local/bin/outpost`), because `rename(2)` is only atomic within the same mount (`EXDEV` across filesystems).
   - Verify checksums/digests, extract the `outpost` binary, `chmod 0755`, `chown root:root`, and `fsync(2)` the new binary.
   - Run a quick pre-flight check on the staged binary (e.g., verify ELF architecture and version output with `outpost openapi dump` or `--version` as an unprivileged subprocess / `nobody` user before touching the live binary).
   - Preserve the current binary as `/usr/local/bin/outpost.prev` (hard link or copy + `fsync` on the same filesystem) so rollback never requires network access.
   - Run pre-update backup (`outpost backup` as `User=outpost` — e.g., via `systemd-run --pipe --wait -p User=outpost` or `setpriv` — while `outpost` is running, or stop `outpost` first and archive).
   - `rename(staged_path, "/usr/local/bin/outpost")` + `fsync(dir_fd("/usr/local/bin"))`.
   - Call `systemctl restart outpost.service` (using D-Bus or `/usr/bin/systemctl`).
   - Poll Outpost's local health/meta endpoint (`http://127.0.0.1:8080/api/v1/meta` or configured `OUTPOST_LISTEN_ADDR`) AND `systemctl is-active outpost.service` until either:
     - **Healthy & version matches target:** mark update `succeeded`.
     - **Unit enters `failed`/crash-loop or health timeout expires:** stop `outpost.service`, restore `/usr/local/bin/outpost.prev` via atomic `rename(2)`, restore the pre-update database archive using the **old** binary's `outpost restore` (as `User=outpost`, matching `docs/upgrade.md` because migrations are forward-only), start `outpost.service`, verify health on the old version, and record `rolled_back` with diagnostic journal tail in `status.json`.

*(Note on `Type=exec` vs `Type=notify`: `deploy/systemd/outpost.service` currently uses `Type=exec`, meaning `systemctl restart outpost.service` returns as soon as `execve()` succeeds — before SQLite migrations or HTTP listener startup finish ([`systemd.service(5)`](https://www.freedesktop.org/software/systemd/man/latest/systemd.service.html)). Therefore, the helper MUST wait on Outpost's HTTP health/meta endpoint rather than trusting `systemctl restart`'s exit code alone — unless `outpost.service` is later upgraded to `Type=notify` with `sd_notify("READY=1")`.)*

---

## 4. Independent Artifact & Digest Verification

### Threat model: why the host helper must never trust URLs or digests supplied by Outpost

If an attacker gains RCE inside the `outpost` web process and asks the host helper to "update", the helper must treat the incoming IPC payload as **untrusted input**:
- Accept **only** a strict semver release tag (matching `^v[0-9]+\.[0-9]+\.[0-9]+(-[0-9A-Za-z.]+)?$`, identical to `.github/workflows/release.yml` line 92) — **never** a URL, repository name, image reference, or digest supplied by `outpost`.
- Hardcode the upstream coordinates inside the helper binary:
  - GitHub repository: `tumbleweedlabs/outpost`
  - Container registry repository: `ghcr.io/tumbleweedlabs/outpost`
  - Allowed release asset naming template: `outpost-<TAG>-linux-<ARCH>.tar.gz` and `SHA256SUMS`

### Verifying GHCR multi-arch OCI manifests & pinning pulls by digest

Outpost's `.github/workflows/release.yml` builds a multi-arch OCI image index (`linux/amd64`, `linux/arm64`) and pushes it to `ghcr.io/tumbleweedlabs/outpost:<TAG>`, verifying it with `scripts/ghcr-manifest verify` and recording the exact index digest in the GitHub Release notes (`Digest: sha256:...`).

How the host helper independently resolves and pins a GHCR image:
1. **OCI Distribution Spec manifest resolution:**
   - For public GHCR packages, request an anonymous pull bearer token from `https://ghcr.io/token?service=ghcr.io&scope=repository:tumbleweedlabs/outpost:pull` (or authenticated with the host's registry credentials if the package is private) ([Working with the Container registry](https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-container-registry), `scripts/ghcr-manifest`).
   - Fetch `GET https://ghcr.io/v2/tumbleweedlabs/outpost/manifests/<TAG>` with `Accept: application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json` ([OCI Distribution Spec](https://github.com/opencontainers/distribution-spec/blob/main/spec.md), [OCI Image Index Spec](https://github.com/opencontainers/image-spec/blob/main/image-index.md)).
   - Compute `sha256` of the raw manifest response bytes and verify it matches the `Docker-Content-Digest` response header (per the OCI Distribution Spec verification requirement and matching `scripts/ghcr-manifest` lines 144–150).
   - Confirm the index contains a descriptor matching the host's `os`/`arch` (`linux/amd64` or `linux/arm64`).
2. **Pull by immutable digest (`@sha256:...`), not mutable tag:**
   - Instruct Docker (`docker pull ghcr.io/tumbleweedlabs/outpost@sha256:<digest>` or `ghcr.io/tumbleweedlabs/outpost:<TAG>@sha256:<digest>`) to pull the verified digest. Docker Engine itself cryptographically verifies every manifest and layer digest against the requested `@sha256:...` digest before marking the pull complete.
   - Cross-check the resolved digest against the digest published in the official GitHub Release (if present in release notes or a machine-readable manifest asset like `SHA256SUMS` / `release-metadata.json`), catching registry/release mismatch.

### Verifying GitHub Release tarballs (`SHA256SUMS` + `assets[].digest` + Immutable Releases)

1. **Dual checksum verification (available today with zero new CI tooling):**
   - The helper queries `GET https://api.github.com/repos/tumbleweedlabs/outpost/releases/tags/<TAG>` directly over HTTPS (enforcing `draft == false`, and `prerelease == false` when the host is configured for Stable).
   - GitHub now automatically computes and exposes an immutable `digest` field (`"sha256:..."`) on every release asset returned by the REST API (verified live on `api.github.com` and documented in [Immutable Releases](https://docs.github.com/en/code-security/supply-chain-security/understanding-your-software-supply-chain/immutable-releases)).
   - The helper downloads both `SHA256SUMS` and `outpost-<TAG>-linux-<ARCH>.tar.gz` from the API's `browser_download_url` (validating HTTPS host is `github.com` / `objects.githubusercontent.com`), then verifies:
     1. The downloaded tarball's SHA-256 matches the matching entry in `SHA256SUMS`.
     2. The downloaded tarball's SHA-256 also matches GitHub's `assets[].digest` field.
     3. When extracting the tarball, extract **only** the expected single binary path (`outpost-<TAG>-linux-<ARCH>/outpost`), rejecting symlinks, `..` traversal, or unexpected file types.
2. **Enabling GitHub Immutable Releases:**
   - Turning on [GitHub Immutable Releases](https://docs.github.com/en/code-security/supply-chain-security/understanding-your-software-supply-chain/immutable-releases) on `tumbleweedlabs/outpost` prevents any published tag or release asset from being silently overwritten after publication and automatically attaches a signed release attestation.
3. **Optional cryptographic provenance (GitHub Artifact Attestations / Sigstore):**
   - Currently `.github/workflows/release.yml` sets `provenance: false` on `docker/build-push-action` (line 208) and does not sign `SHA256SUMS` or container images yet.
   - Adding [`actions/attest-build-provenance`](https://docs.github.com/en/actions/security-for-github-actions/using-artifact-attestations/using-artifact-attestations-to-establish-provenance-for-builds) (for both the release tarballs and the GHCR multi-arch digest) generates Sigstore OIDC bundles tied to `https://token.actions.githubusercontent.com` and workflow identity `https://github.com/tumbleweedlabs/outpost/.github/workflows/release.yml@refs/tags/<TAG>`.
   - A Go helper can verify those Sigstore bundles directly in-process using `github.com/sigstore/sigstore-go` (no `cosign` or `gh` CLI dependency required on the host), eliminating trust in GitHub's TLS transport alone and proving the exact artifact was built by `release.yml` from a tagged commit.
   - **Pragmatic recommendation:** Ship Phase 1 with hardcoded repo + GitHub API `assets[].digest` + `SHA256SUMS` + GHCR `@sha256:` digest pinning + GitHub Immutable Releases enabled; optionally layer in `actions/attest-build-provenance` + `sigstore-go` verification in Phase 2 (or enable attestations in `release.yml` right away so artifacts are already attested).

---

## 5. GitHub Releases REST API Conditional Polling & Rate Limits

### Primary endpoints & `prerelease` vs. `latest` behavior

From [GitHub REST API — Releases](https://docs.github.com/en/rest/releases/releases):

1. **`GET /repos/{owner}/{repo}/releases/latest`** (for the **Stable** channel):
   - Returns the latest published full release (`draft: false`, `prerelease: false`).
   - Drafts and prereleases can **never** be returned by `/releases/latest` (nor set as `make_latest: "true"`).
   - **Ordering caveat:** Official documentation states: *"The latest release is the most recent non-prerelease, non-draft release, sorted by the `created_at` attribute. The `created_at` attribute is the date of the commit used for the release, and not the date when the release was drafted or published."* (When creating/updating releases via API, `make_latest` defaults to `"true"` and can also be `"legacy"`.)
   - **Implication for Outpost:** If a maintenance patch (e.g., `v1.0.4`) is released from an older branch after `v1.1.0`, `/releases/latest` might point to whichever release was marked latest/most recent rather than strictly highest semver. Outpost should still compare versions using semver (`vX.Y.Z`) and never offer a downgrade as an "update available" — or, even simpler, fetch `/repos/tumbleweedlabs/outpost/releases?per_page=30` once and derive **both** Stable (highest semver with `!draft && !prerelease`) and Edge (highest semver with `!draft`, whether prerelease or full release) from the same single cached response!

2. **`GET /repos/{owner}/{repo}/releases`** (for the **Edge** channel, or unified check for both channels):
   - Returns published releases (and drafts only if authenticated with push access).
   - Pagination: `per_page` defaults to `30`, maximum `100`; `page` defaults to `1`; follow the `Link` response header if paginating ([GitHub REST API — Releases](https://docs.github.com/en/rest/releases/releases)).
   - Returns mixed `prerelease: true` and `prerelease: false` items ordered newest-first.
   - **Important for Edge channel:** Because a newer Stable release (e.g., `v1.1.0`, `prerelease: false`) is newer than an earlier RC (`v1.1.0-rc.2`, `prerelease: true`), the Edge channel should consider **all non-draft releases** (`prerelease: true` *and* `prerelease: false`) and pick the highest valid semver tag! Using `per_page=30` on page 1 easily covers the newest Stable and Edge releases in a single request (unless >30 prereleases were cut since the last full release, in which case Stable can fall back to `/releases/latest` or follow `Link: rel="next"`).

### Rate limits & the critical `304 Not Modified` authentication catch

From [Rate limits for the REST API](https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api) and [Best practices for using the REST API](https://docs.github.com/en/rest/using-the-rest-api/best-practices-for-using-the-rest-api):

- **Unauthenticated primary rate limit:** **60 requests per hour per originating IP address** (for public repositories).
- **Authenticated primary rate limit:** **5,000 requests per hour** per user/PAT (and required anyway while a repo is private).
- **Critical `ETag` / `If-None-Match` (`304 Not Modified`) nuance:**
  GitHub's current official documentation states verbatim:
  > *"Making a conditional request does not count against your primary rate limit if a `304` response is returned **and the request was made while correctly authorized with an Authorization header**."*
  - **Empirically verified live** against `https://api.github.com/repos/cli/cli/releases/latest` (public repository, no `Authorization` header):
    - Request 1 (`200 OK`): `X-RateLimit-Limit: 60`, `X-RateLimit-Remaining: 59`, returned `ETag: W/"..."`.
    - Request 2 with `If-None-Match: <ETag>` (`304 Not Modified`): `X-RateLimit-Limit: 60`, `X-RateLimit-Remaining: 58`.
  - **What this means for Outpost:**
    1. **Still send `ETag` / `If-None-Match` always:** It saves bandwidth and JSON parsing on every unchanged poll, AND makes polls free whenever the operator configures a GitHub token.
    2. **Do NOT rely on unauthenticated `304`s being free:** Design the background check interval assuming every unauthenticated poll costs 1 of the 60/hr/IP quota. Polling once every **6 hours** (4 req/day) with small random jitter and a manual-check cooldown (e.g., 60s–5m) uses <0.3% of the unauthenticated IP quota, even if several Outpost Instances share a NAT IP.
    3. **Always honor rate-limit headers:** Send a clear `User-Agent: Outpost/<version>` and `Accept: application/vnd.github+json` (`X-GitHub-Api-Version: 2022-11-28`), read `X-RateLimit-Remaining`, `X-RateLimit-Reset`, and `Retry-After` on `403`/`429`, and back off until reset rather than retrying in a loop.
    4. **Support an optional GitHub token (`OUTPOST_UPDATE_GITHUB_TOKEN` or similar):** Gives 5,000 req/hr, makes `304 Not Modified` free, and works seamlessly while the repository is private (as noted in `docs/install.md`).

---

## Primary Sources Cited

- Coolify v4 API Authorization & Token Scopes: https://coolify.io/docs/api-reference/authorization
- Coolify v4 API — Update Application by UUID (`PATCH /api/v1/applications/{uuid}`): https://coolify.io/docs/api-reference/api/operations/update-application-by-uuid
- Coolify v4 API — Deploy by Tag or UUID (`POST /api/v1/deploy`): https://coolify.io/docs/api-reference/api/operations/deploy-by-tag-or-uuid
- Coolify v4 API — Get Deployment by UUID (`GET /api/v1/deployments/{uuid}`): https://coolify.io/docs/api-reference/api/operations/get-deployment-by-uuid
- Coolify v4 Rolling Updates: https://coolify.io/docs/knowledge-base/rolling-updates
- Coolify v4 Traefik Proxy Overview: https://coolify.io/docs/knowledge-base/proxy/traefik/overview
- Coolify `v4.x` API Routes (`routes/api.php`): https://github.com/coollabsio/coolify/blob/v4.x/routes/api.php
- Coolify `v4.x` Applications Controller (`ApplicationsController.php`): https://github.com/coollabsio/coolify/blob/v4.x/app/Http/Controllers/Api/ApplicationsController.php
- Coolify `v4.x` Deployment Job (`ApplicationDeploymentJob.php`): https://github.com/coollabsio/coolify/blob/v4.x/app/Jobs/ApplicationDeploymentJob.php
- Coolify `v4.x` Validation Patterns (`ValidationPatterns.php`): https://github.com/coollabsio/coolify/blob/v4.x/app/Support/ValidationPatterns.php
- Docker Engine Security — Docker Daemon Attack Surface: https://docs.docker.com/engine/security/#docker-daemon-attack-surface
- Docker Engine — Protect the Docker Daemon Socket: https://docs.docker.com/engine/security/protect-access/
- Docker Engine — Rootless Mode: https://docs.docker.com/engine/security/rootless/
- Docker Compose CLI — `docker compose pull`: https://docs.docker.com/reference/cli/docker/compose/pull/
- Docker Compose CLI — `docker compose up`: https://docs.docker.com/reference/cli/docker/compose/up/
- Docker Compose — Lifecycle: https://docs.docker.com/compose/how-tos/lifecycle/
- Tecnativa `docker-socket-proxy`: https://github.com/Tecnativa/docker-socket-proxy
- Wollomatic `socket-proxy`: https://github.com/wollomatic/socket-proxy
- systemd manual — `systemd.exec(5)`: https://www.freedesktop.org/software/systemd/man/latest/systemd.exec.html
- systemd manual — `systemd.socket(5)`: https://www.freedesktop.org/software/systemd/man/latest/systemd.socket.html
- systemd manual — `systemd.path(5)`: https://www.freedesktop.org/software/systemd/man/latest/systemd.path.html
- systemd manual — `systemd.service(5)`: https://www.freedesktop.org/software/systemd/man/latest/systemd.service.html
- Linux manual — `rename(2)`: https://man7.org/linux/man-pages/man2/rename.2.html
- Linux manual — `open(2)` (`ETXTBSY`): https://man7.org/linux/man-pages/man2/open.2.html
- Linux manual — `unix(7)` (`SO_PEERCRED`): https://man7.org/linux/man-pages/man7/unix.7.html
- OCI Distribution Specification: https://github.com/opencontainers/distribution-spec/blob/main/spec.md
- OCI Image Index Specification: https://github.com/opencontainers/image-spec/blob/main/image-index.md
- GitHub Docs — Working with the Container Registry (GHCR): https://docs.github.com/en/packages/working-with-a-github-packages-registry/working-with-the-container-registry
- GitHub Docs — Artifact Attestations: https://docs.github.com/en/actions/security-for-github-actions/using-artifact-attestations/using-artifact-attestations-to-establish-provenance-for-builds
- GitHub Docs — Immutable Releases: https://docs.github.com/en/code-security/supply-chain-security/understanding-your-software-supply-chain/immutable-releases
- GitHub Docs — REST API Endpoints for Releases: https://docs.github.com/en/rest/releases/releases
- GitHub Docs — Rate Limits for the REST API: https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api
- GitHub Docs — Best Practices for Using the REST API (Conditional Requests): https://docs.github.com/en/rest/using-the-rest-api/best-practices-for-using-the-rest-api
