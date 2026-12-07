<img src="assets/icon.svg" width="64" height="64" alt="">

# Outpost

A self-hosted personal cloud for individuals, families, and small teams. Outpost brings **Mail**, **Calendar**, **Contacts**, **Tasks**, **Drive**, and **Notes** together in one private workspace you run on your own hardware.

**[User Guide (GitHub Wiki)](https://github.com/tumbleweedlabs/outpost/wiki)** · **[Install](docs/install.md)** · **[Changelog](CHANGELOG.md)**

> **Latest release:** [v1.0.0-rc.5](https://github.com/tumbleweedlabs/outpost/releases/tag/v1.0.0-rc.5) — adds **Tasks** as Outpost's sixth app (Kanban board, List view, subtasks, scheduling, recurrence, blockers, reminders, floating Task List, and cross-app links). See the [v1.0.0-rc.5 release notes](docs/releases/v1.0.0-rc.5.md) for what's new and upgrade steps.

![Outpost workspace showing Notes alongside Mail, Calendar, Contacts, Tasks, and Drive](docs/images/outpost-workspace.png)

## Why Outpost

- **You own your data — in plain files, with no lock-in.** Drive files and Notes are stored as ordinary files and Obsidian-compatible Markdown on your local disk or S3-compatible bucket, not locked inside a proprietary database blob. You can browse them directly, back them up with standard tools, or sync them alongside tools like Syncthing.
- **Built for daily productivity, obsessed with usability.** Outpost is designed to feel quick and calm during real work: unified cross-app search and command palette, shared multi-selection and right-click menus, customizable keyboard shortcuts across every app, a Kanban Tasks board and floating Task List linked across every app, background desktop notifications via Web Push, live Styled and Raw Markdown editing, native file previews, and unsaved drafts preserved as you switch between apps.
- **Works alongside the apps you already use.** Outpost speaks open standards — CalDAV, CardDAV, IMAP, POP3, and SMTP — and syncs with Google, iCloud, Fastmail, and Microsoft 365. Your phone and desktop apps keep working right next to the web workspace.
- **Private and self-contained by default.** Outpost ships as a single Go binary (or one Docker container) backed by SQLite. All fonts, icons, and scripts are served by your Instance with zero external tracking, remote images in email are blocked until you choose to load them, and every User gets a private Workspace that even the server Admin cannot read.

## Inside Outpost

| [Mail](https://github.com/tumbleweedlabs/outpost/wiki/Mail) | [Calendar](https://github.com/tumbleweedlabs/outpost/wiki/Calendar) |
| :---: | :---: |
| ![Outpost Mail showing Comfortable rows, Contacts avatars, Pin, linked tasks, and attachments](docs/images/outpost-mail.png) | ![Outpost Calendar showing a multi-calendar Week view with Birthdays and Tasks overlays](docs/images/outpost-calendar.png) |
| **[Contacts](https://github.com/tumbleweedlabs/outpost/wiki/Contacts)** | **[Tasks](https://github.com/tumbleweedlabs/outpost/wiki/Tasks)** |
| ![Outpost Contacts showing Address Books, Contact Groups, and linked tasks](docs/images/outpost-contacts.png) | ![Outpost Tasks showing Kanban Board columns, subtasks, tags, Waiting On blockers, and links](docs/images/outpost-tasks.png) |
| **[Drive](https://github.com/tumbleweedlabs/outpost/wiki/Drive)** | **[Floating Task List](https://github.com/tumbleweedlabs/outpost/wiki/Tasks#floating-task-list)** |
| ![Outpost Drive showing folder navigation, file list, and Details inspector](docs/images/outpost-drive.png) | ![Floating Task List docked alongside Mail for quick capture across any app](docs/images/outpost-tasks-float.png) |

## Documentation

### User Guide (GitHub Wiki)

For detailed, end-user documentation on how to use Outpost day to day, see the **[Outpost User Guide on the GitHub Wiki](https://github.com/tumbleweedlabs/outpost/wiki)**:

- [Getting Started & Workspace Tour](https://github.com/tumbleweedlabs/outpost/wiki/Getting-Started), [Search & Command Palette](https://github.com/tumbleweedlabs/outpost/wiki/Search-and-Command-Palette), and [Keyboard Shortcuts](https://github.com/tumbleweedlabs/outpost/wiki/Keyboard-Shortcuts)
- Apps: [Mail](https://github.com/tumbleweedlabs/outpost/wiki/Mail), [Calendar](https://github.com/tumbleweedlabs/outpost/wiki/Calendar), [Contacts](https://github.com/tumbleweedlabs/outpost/wiki/Contacts), [Tasks](https://github.com/tumbleweedlabs/outpost/wiki/Tasks), [Drive](https://github.com/tumbleweedlabs/outpost/wiki/Drive), [Share Links](https://github.com/tumbleweedlabs/outpost/wiki/Share-Links), and [Notes](https://github.com/tumbleweedlabs/outpost/wiki/Notes)
- Account & devices: [Sync & Native Apps (CalDAV & CardDAV)](https://github.com/tumbleweedlabs/outpost/wiki/Sync-and-Native-Apps), [User Settings](https://github.com/tumbleweedlabs/outpost/wiki/User-Settings), and [Admin Guide (In-App)](https://github.com/tumbleweedlabs/outpost/wiki/Admin-Guide)

### Running an Instance

- [Install](docs/install.md) with Docker Compose or on bare metal with systemd, including the reverse proxy and TLS
- [Upgrade](docs/upgrade.md) and the [changelog](CHANGELOG.md)
- [Back up and restore](docs/backup-and-restore.md)
- [Settings reference](docs/configuration.md), every setting with its environment variable and default
- [Metrics and health checks](docs/metrics.md)
- [Outbound SMTP and storage warnings](docs/outbound-smtp.md)
- [Account API and Admin recovery guide](docs/account-api.md)
- [Release checklist](docs/release-checklist.md), for maintainers

Created in [T3 Code](https://t3.codes).

---

## Building and live development

Run `make build` to compile the production SPA and embed it in the pure-Go `outpost` binary (along with `outpost-fakemail`). Run `./outpost serve` to serve both the web UI and the API. Fonts, icons, and scripts are served by the Instance. A plain Go build, including `go test -race ./...`, uses the committed placeholder and can run without Node or generated assets.

### Live development

`make dev` runs a live Instance with no Docker: the Go backend and the Vite dev server behind one HTTPS address. It prints the address (`make dev-address` prints it again later), which by default uses this machine's network IP on port 5173 so a phone or another computer can open it too. UI edits reload on save, and Go edits rebuild and restart the backend in a few seconds; if a Go build fails, the previous backend keeps running and the error is printed. A backend that stops on its own is restarted automatically. It requires Go and Node; media previews use `ffmpeg`, `vips`, and `pdftoppm` when installed.

Dev data lives in `~/outpost-dev-data` and survives restarts, so you only run first-time setup once. Before the backend applies a migration this data has not seen, `make dev` saves a snapshot of the whole folder. `make dev-snapshot` saves one by hand, `make dev-snapshots` lists them, and `make dev-restore` puts the newest back (`SNAPSHOT=<name>` for another). The five newest are kept. Stop a `make dev` running in a terminal before taking or restoring a snapshot.

The address is always HTTPS, signed by a local certificate authority, so sessions, cookies, and origin checks behave as they do on a real Instance. The first run creates a certificate authority in `~/outpost-dev-data/.dev/tls` (`ca.crt` and `ca.key`) and keeps it across restarts, restores, and network IP changes — only the server certificate is reissued. Trust `ca.crt` once per device to remove browser warnings (on macOS, add it to Keychain Access and set it to "Always Trust"; on iOS, install it as a profile and enable it under Settings → General → About → Certificate Trust Settings). To reuse an authority your devices already trust, place its `ca.crt` and `ca.key` in that folder before the first run.

On macOS, `make dev-install` registers a login service that runs the live Instance from the checkout where it was installed. `make dev-logs` follows its log, `make dev-address` prints its URL, and `make dev-uninstall` removes it. The service captures the `PATH` and `OUTPOST_*` variables from the shell that installed it and runs the runner binary built at install time, so re-run `make dev-install` after changing those settings or updating `cmd/outpost-dev`. One data folder serves one live Instance at a time; with the service installed, a separate `make dev` run needs its own `OUTPOST_DEV_DATA_DIR` and ports.

| Setting                    | Default              | Meaning                                                               |
| -------------------------- | -------------------- | --------------------------------------------------------------------- |
| `OUTPOST_DEV_DATA_DIR`     | `~/outpost-dev-data` | Where the dev data, snapshots, and logs live                          |
| `OUTPOST_DEV_HOST`         | `auto`               | Host in the address: `auto` (network IP), `localhost`, or a host name |
| `OUTPOST_DEV_PORT`         | `5173`               | Port of the HTTPS address                                             |
| `OUTPOST_DEV_BACKEND_PORT` | `18080`              | Loopback port the Go backend listens on behind Vite                   |

Signing in with Google requires `OUTPOST_DEV_HOST=localhost` or a host name, because Google does not redirect to a bare IP address; register the redirect URI with the `https://` address. Other `OUTPOST_*` environment variables reach the backend unchanged.

To run the two halves separately, start `npm --prefix web run dev` alongside an Outpost API. Started this way, Vite serves plain HTTP and proxies API and DAV requests to `http://127.0.0.1:8080`, or to `OUTPOST_DEV_BACKEND`. Set the API's `OUTPOST_PUBLIC_URL` to the Vite origin so cookie-authenticated writes pass the origin check. Run `npm --prefix web test` for the frontend unit tests.

## Docker

For a production Instance, use the release image and the reference stack in `deploy/`, as described in [Install](docs/install.md#docker-compose).

The `compose.yaml` at the root of the repository is for development and builds the image from your checkout:

```sh
docker compose up --build -d
```

Open `http://localhost:8080` to create the first Admin account. Compose publishes port 8080 on loopback; set `OUTPOST_HOST_PORT` to change the host port. Data lives in the `outpost-data` volume mounted at `/var/lib/outpost`, which `docker compose down` keeps and `--volumes` deletes. If you bind-mount a host directory instead, give UID/GID `10001:10001` ownership of it before starting Outpost.

The container image bundles FFmpeg, libvips with the libheif/libde265 HEIC decoder, and Poppler (`pdftoppm` and `pdftotext`). Outpost runs media helpers as isolated subprocesses. Inside the image, `/usr/share/doc/outpost/` contains Outpost's license, notices, Go dependency attributions, and exact Debian source links for bundled packages; Debian package licenses live under `/usr/share/doc/<package>/copyright`.

`bash scripts/test-docker.sh` (requires Docker Compose, `curl`, and `jq`) builds the image and runs it in a disposable Compose project using the dev `compose.yaml`, or the reference stack when passed `--compose reference`. It runs `outpost doctor`, verifies HEIC, TIFF, PDF, and video previews, checks setup and sign-in across container restarts and replacements, tests Calendar/Contacts search and CalDAV/CardDAV reads with an App Password, and checks Mail startup with no accounts connected. Set `OUTPOST_IMAGE` to test a prebuilt image tag instead of building locally. The release workflow runs this check on each architecture before publishing ([release checklist](docs/release-checklist.md#cut-a-release)).

## Upgrading

See [Upgrade](docs/upgrade.md) for the standard upgrade procedure. Version-specific notes and migration details live in [`docs/releases/`](docs/releases/) (for example, [v1.0.0-rc.5](docs/releases/v1.0.0-rc.5.md)) and [CHANGELOG.md](CHANGELOG.md).

## Administration and infrastructure configuration

Opening a fresh Instance launches the first Admin setup screen. Registration defaults to invite-only and can be changed in **Admin → Sign-in & security**. Any setting configured via environment variables or `outpost.toml` is marked `Managed by config` in the Admin UI; settings marked `Applies after restart` take effect once Outpost restarts. Every configuration key, environment variable, and default is listed in the [Settings reference](docs/configuration.md).

### OAuth provider registration (Google, Microsoft 365, and other servers)

Admins can register OAuth applications under **Admin → Connected accounts → Sign in with a provider** so Users can connect external calendars, contacts, and mailboxes without app passwords:

- **Google (Calendar, Contacts, and Gmail):** Create a Web application OAuth client in Google Cloud with the redirect URI `<OUTPOST_PUBLIC_URL>/api/v1/sync/oauth/callback`. Enable the **Google Calendar API** and **People API**, and add the `https://mail.google.com/` scope on the consent screen if Users will also connect Gmail via OAuth. Instant Google Calendar webhook updates are off by default and require an HTTPS `OUTPOST_PUBLIC_URL` on a public host name.
- **Microsoft 365 / Outlook.com (Mail):** Register an application in the Microsoft Entra admin center with the account type *"Accounts in any organizational directory and personal Microsoft accounts"*, redirect URI `<OUTPOST_PUBLIC_URL>/api/v1/sync/oauth/callback`, delegated permissions `IMAP.AccessAsUser.All`, `SMTP.Send`, and `offline_access`, and a client secret.
- **Fastmail and other CalDAV/CardDAV servers:** Register the same callback URL (`<OUTPOST_PUBLIC_URL>/api/v1/sync/oauth/callback`) and enter the server details under **Admin → Connected accounts**.

Polling intervals (default 3 minutes while active, 20 minutes while away) and the private-network origin allowlist for local feeds or self-hosted DAV servers are configured under **Admin → Connected accounts → Advanced**.

### Local storage and Workspace overrides

Drive and Notes index regular files and folders under `<storage root>/users/<storage_slug>/` at startup, defaulting to `<data.dir>/storage`. Each Workspace has a protected `Notes/` folder at its root. Before applying schema migrations, Outpost writes a SQLite snapshot under `<data.dir>/backups/pre-migration/`.

Outpost watches local directories for external changes and runs a full safety check every 15 minutes (or polls every 5 seconds when filesystem watches are unavailable).

Configure the Instance storage root via `OUTPOST_STORAGE_LOCAL_ROOT`, `[storage] local_root` in `outpost.toml`, or **Admin → Storage** (read in that precedence order; applies after restart). Outpost binds a storage directory to the Instance using a `.outpost-storage-id` marker. To move an existing Instance's storage, stop writes, copy both `.outpost-storage-id` and the entire `users/` tree to the new path, update the setting, and restart. Startup refuses a missing or mismatched marker on a previously bound Instance. Database backups cover SQLite metadata only — back up the plain file tree and the Instance Master Key separately ([Back up and restore](docs/backup-and-restore.md)).

To attach an existing local directory to a single Workspace, open **Admin → Users & invites**, select the User, and open **Storage location** (requires Step-up Re-authentication). In Docker, enter the path as seen inside the container. Clearing the override returns the Workspace to `users/<storage_slug>/` without moving files on either tree.

For config-managed deployments, create the User first and map their storage slug in `outpost.toml` or via environment variable:

```toml
[storage.workspace_local_roots]
alice = "/srv/syncthing/alice"
```

`OUTPOST_WORKSPACE_LOCAL_ROOTS='{"alice":"/mnt/alice"}'` overrides the TOML entry. Each declared entry locks that Workspace's setting in the Admin UI (an empty string locks it to the Instance default). Override directories must be disjoint from one another, the Instance data directory, and the default `users/` tree (symlinks are resolved before checking). If an attached directory is missing or an empty mountpoint at startup, Outpost marks that Workspace unavailable and preserves its index until the directory returns or the override is changed.

Trashed items live inside each Workspace's `.trash/` directory with metadata tracked in SQLite. Retention defaults to 30 days and is configured via `OUTPOST_DRIVE_TRASH_RETENTION_DAYS` or `[drive] trash_retention_days` in `outpost.toml`.

### S3-compatible storage

Configure S3-compatible storage as the Instance default in **Admin → Storage** (applies after restart; reads each Workspace from `<prefix>/users/<storage_slug>/`) or per Workspace in **Admin → Users & invites → [user] → Storage location**. Precedence is environment variables, then `outpost.toml`, then Admin UI settings:

```toml
[storage]
backend = "s3"

[storage.s3]
endpoint = "https://s3.example.com"
region = "us-east-1"
bucket = "outpost"
prefix = "drive"
path_style = true
```

Environment keys use `OUTPOST_STORAGE_BACKEND` and `OUTPOST_STORAGE_S3_ENDPOINT`, `_REGION`, `_BUCKET`, `_PREFIX`, `_PATH_STYLE`, `_ACCESS_KEY_ID`, and `_SECRET_ACCESS_KEY`. Config-managed per-Workspace overrides use `[storage.workspace_s3_overrides.<storage_slug>]` or the `OUTPOST_WORKSPACE_S3_OVERRIDES` JSON map (including `access_key_id` and `secret_access_key`). Credentials saved via the Admin UI are encrypted in SQLite. Outpost rejects overlapping Workspace prefixes in the same bucket and reserves the default `users/` prefix.

Per-Workspace S3 assignments verify required permissions before saving:

- **Read (required):** `s3:ListBucket` on the effective prefix and `s3:GetObject` under it.
- **Write:** `s3:PutObject` (plus multipart upload permissions for large files; consider a bucket lifecycle rule to abort incomplete multipart uploads).
- **Delete (requires Write):** `s3:DeleteObject` (needed for Trash, restore, rename, and move).

Write-only assignments reuse reserved verification objects under `.outpost/`. Through the Workspace storage API, optional `s3.write` and `s3.delete` flags default to Read-only on new overrides and preserve omitted flags on updates (except disabling `write` also clears `delete`).

**Provider notes (Backblaze B2 and iDrive e2):** Both work for Read, Write, and Delete. On Backblaze B2, `keyID` maps to Access Key ID and `applicationKey` maps to Secret Access Key. Because B2 does not support conditional writes (`If-Match` / `If-None-Match`), and iDrive e2 buckets with default encryption mishandle conditional writes, Outpost detects this during its write check and falls back to an in-process lock plus `HeadObject` ETag check. That prevents concurrent Outpost clients from overwriting each other, though it cannot prevent an external program from writing the same key at the same instant. On versioned B2 buckets, overwritten and deleted objects remain in B2 version history according to your bucket lifecycle rules.

Active S3 Workspaces are checked every 30 seconds and idle ones every 10 minutes.

### Drive limits, media previews, and PDF text indexing

- **Uploads:** Files up to `OUTPOST_DRIVE_MAX_SIMPLE_UPLOAD_BYTES` (`[drive] max_simple_upload_bytes`, default `25 MiB`, max `100 MiB`) upload in a single streaming request. Larger files automatically use tus v1.0 resumable chunked uploads (`/api/v1/uploads`) in `OUTPOST_DRIVE_TUS_CHUNK_BYTES` chunks (`[drive] tus_chunk_bytes`, default `16 MiB`, max `64 MiB`), purging abandoned partial uploads after 24 hours. Restart to apply changes.
- **ZIP downloads:** Folder and multi-item ZIP downloads default to 10,000 entries and 5 GiB uncompressed (`OUTPOST_DRIVE_ARCHIVE_MAX_ENTRIES` / `OUTPOST_DRIVE_ARCHIVE_MAX_BYTES`, or `[drive]` `archive_max_entries` / `archive_max_bytes`). Restart to apply changes.
- **PDF body search:** Drive indexes standalone Markdown, supported plain-text files up to 2 MiB, and embedded PDF text up to 25 MiB (up to 256 KiB extracted per file). The Docker image includes `pdftotext`. On a standalone install, install Poppler and restart Outpost to index existing PDFs; PDF filenames and metadata remain searchable without Poppler.
- **Media preview helpers:** The standalone binary handles JPEG, PNG, GIF, WebP, BMP, AVIF, and embedded JPEGs in DNG, CR2, CR3, NEF, and ARW files. On Linux, adding `prlimit` and these optional tools to Outpost's `PATH` enables extra previews:
  - `vips` (`vips thumbnail` and `vipsheader` with libheif) for HEIC and TIFF
  - `pdftoppm` for PDF cover thumbnails
  - `ffmpeg` and `ffprobe` for video posters and media metadata
- **Helper safety limits & preview cache:** Image inputs cap at 200 MiB / 100 MP and PDF covers at 200 MiB. Each helper job has a 30-second timeout, 1 GiB address-space limit, 16 MiB output limit, and 4 MiB bounded-range read budget for video (including S3 sources). Derived previews are cached under `<data.dir>/cache/previews/` (exclude this folder from backups). Cache size defaults to 2 GiB LRU (`OUTPOST_DRIVE_PREVIEW_CACHE_BYTES` / `[drive] preview_cache_bytes`) with up to 2 workers (`OUTPOST_DRIVE_PREVIEW_WORKERS` / `[drive] preview_workers`, range 1–8).

### Mail cache and remote image proxy

Full copies of recent IMAP messages are stored compressed per Workspace under `<data.dir>/cache/mail/` (exclude or treat as regenerable cache for IMAP; note POP3 mail is kept permanently because the server may no longer hold a copy). Each Workspace's IMAP cache defaults to 1 GiB LRU and is configured via `OUTPOST_MAIL_CACHE_LIMIT_BYTES` or `[mail] cache_limit_bytes`.

When Users load blocked remote images in email, Outpost fetches them through its built-in image proxy (which blocks private network addresses). Admins can switch this in **Admin → General → Mail → Pictures in messages** (`Load through Outpost` vs `Load from the sender` with no referrer).

### Share Link governance

In **Admin → General → Sharing**, Admins can pause all Share Links Instance-wide or set a maximum Share Link lifetime (`OUTPOST_SHARES_MAX_LIFETIME_HOURS` or `[shares] max_lifetime_hours` in `outpost.toml`; `0` disables the cap). New or edited links are capped at that lifetime from the save time while existing links keep their current expiration until edited.

In **Admin → Users & invites**, opening a User and clicking **Revoke all Share Links** permanently invalidates all of that User's links (requires Step-up Re-authentication and writes a metadata-only audit entry).

### Background desktop notifications (Web Push)

Outpost can deliver new-mail notifications, Calendar reminders, and Task reminders through browser Web Push even when no Outpost tab is open (requires HTTPS). Pushes carry only an event type and opaque ID through allowlisted browser push services; the service worker fetches notification text over the signed-in User's session so message, event, and task content never passes through third-party push relays. Admins can disable Web Push Instance-wide in **Admin → General → Notifications** (`OUTPOST_WEB_PUSH_ENABLED` or `[web_push] enabled` in `outpost.toml`, default `true`).

### Direct TLS and graceful shutdown

Set `OUTPOST_TLS_CERT_FILE`, `OUTPOST_TLS_KEY_FILE`, and an `https://` `OUTPOST_PUBLIC_URL` to terminate TLS directly in `outpost serve` (sends `Strict-Transport-Security: max-age=31536000`). Outpost checks certificate and key modification times every second and also reloads immediately on `SIGHUP`, keeping the previous valid pair active if loading fails.

On `SIGINT` or `SIGTERM`, Outpost closes SSE streams, stops claiming new background jobs, drains active requests and jobs for up to 10 seconds, then cancels unfinished work with 2 seconds for cleanup.

## Verification and testing

Use the Go version in `go.mod` (`1.27.4`) and Node 26. From a checkout or worktree, run:

```sh
make preflight-setup   # first use and after web/package-lock.json changes
make preflight         # both required checks on this machine
```

On Linux hosts that need Chromium system libraries, run `make preflight-setup PLAYWRIGHT_INSTALL_FLAGS=--with-deps`. Run one browser/build invocation per worktree at a time so binaries and diagnostic outputs stay isolated.

Common targets:

- `go test -race ./path/to/package` — targeted Go tests during iteration
- `make ci-go` / `make ci-contract` — full race-enabled Go suite or contract + web + Playwright suite
- `make check-config-docs` / `make generate-config-docs` — verify or regenerate [`docs/configuration.md`](docs/configuration.md) from `internal/config`
- `make check-vulns` — scan Go and production web dependencies for vulnerabilities
- `make check-deploy` / `make check-packaging` — validate `deploy/` manifests, systemd units, release binary, and Docker smoke tests
- `make check-new-tests BASE=origin/main` — stress newly added or changed Go tests (`-race -count=5 -shuffle=on`) and Playwright specs (`--repeat-each=3`), then rerun under CPU load (`scripts/under-load`)
- `make test-loaded` — run the full Go suite and all Playwright scenarios once under CPU load
- `make test-smoke` — build the embedded binary and run Chromium end-to-end tests against fresh temporary Instances (fails if Chromium requests any external HTTP origin; traces and logs saved to `web/test-results/` on failure)
- `make lint-workflows` — lint `.github/workflows/` with `actionlint`
- Script self-tests: `make check-land-group`, `make check-renumber-migrations`, `make check-interop-scripts`, `make test-go-test-shard`, `make test-vps-backup`, `make test-build-release`, `make test-ghcr-manifest`, `make test-check-vulns`, `make test-check-api-break`, `make test-release-upgrade`, `make test-check-deploy`, `make test-check-binary`, `make test-check-new-tests`, `make test-clean-worktrees`

### Required checks (`make ci-local`)

`main` requires the `go` and `contract` commit statuses on every pull request. Push your branch, then run:

```sh
make ci-local                  # tests pushed HEAD merged with origin/main
make ci-local COMMIT=<commit>  # tests any pushed commit
```

`scripts/ci-local` merges the pushed commit with `origin/main` inside a Linux container (`scripts/ci-local.Dockerfile`: Go, Node 26, and Chromium) without touching your checkout, runs every job behind both checks, and posts `go` and `contract` statuses to GitHub. Requires Docker (on macOS, e.g. `colima start --cpu 10 --memory 24`). Use `scripts/ci-local --no-post` to run without posting statuses. Job logs are kept in `~/.cache/outpost-ci-local/<commit>-<time>/`.

| Check      | Jobs behind it                                | Run one by hand                                                |
| ---------- | --------------------------------------------- | -------------------------------------------------------------- |
| `go`       | `go-vet`, `go-rest`, `go-app-1` to `go-app-6` | `make ci-go-vet`, `make ci-go-rest`, `make ci-go-app SHARD=2/6` |
| `contract` | `contract-checks`, `e2e`                      | `make ci-contract-checks`, `make ci-e2e`                       |

`.github/workflows/ci.yml` can also be triggered manually on GitHub's runners (`gh workflow run ci.yml --ref <branch>`, after merging `origin/main`), where `internal/app` runs in 4 slices (`scripts/go-test-shard`) and Playwright scenarios run in 3 slices.

### Notices, seeding, and the load gate

- **Dependency notices:** `NOTICE` and `notices/` record licenses for every Go and web dependency shipped in the binary. Run `make generate-notices` after adding or upgrading dependencies and commit the result. `make check-notices` and `make check-licenses` run in `contract`; release builds refuse to start without valid notices.
- **Reference Workspace seeder:** `cmd/outpost-seed` populates a data directory with a realistic Reference Workspace ([ADR-0017](docs/adr/0017-phased-mvp-build-sequence-and-testing-strategy.md) — ~10,000 emails, 5,000 Drive files, 1,000 Notes, 2,000 events, and 2,000 Contacts, using an ephemeral fake mail server unless `-imap-addr` is given):

  ```sh
  go run ./cmd/outpost-seed -data-dir /tmp/outpost-seed
  ```

  Flags like `-emails`, `-files`, `-notes`, `-events`, `-contacts`, and `-seed` adjust counts and determinism (`-h` lists all flags).
- **Load gate:** `make load-gate` builds a release binary, seeds a Reference Workspace, and checks idle memory, startup time, and list/search latency against `internal/loadgate/baseline.json` (`make load-gate LOADGATE_ARGS=-record` records a new baseline; see [the load-gate baseline](docs/release-checklist.md#the-load-gate-baseline)).

### Protocol interop (DAV and mail)

`make test-interop` runs `interop`-tagged tests against real servers and clients on loopback ports:

- Outpost's sync client against [Radicale](https://radicale.org) (CalDAV/CardDAV discovery, conditional writes, incremental sync, and conflict handling)
- Outpost's DAV server against [vdirsyncer](https://vdirsyncer.pimutils.org) (discovery, two-way sync, and idempotent repeats)
- Outpost's mail client against digest-pinned [Dovecot](https://www.dovecot.org) (IMAP/POP3) and [Mailpit](https://mailpit.axllent.org) (SMTP) Docker containers (TLS/STARTTLS/STLS, certificate pinning, `QRESYNC`/`CONDSTORE`, `IDLE`, flags/moves, folder operations, drafts, SMTP send + Sent append, POP3 retention, and remote `SEARCH`)

Requires `python3` with `venv` and a running Docker daemon. Pinned Python packages (`scripts/interop/requirements.txt`) install into `~/.cache/outpost/interop` (or `$OUTPOST_INTEROP_CACHE`). To update pinned DAV dependencies, edit `scripts/interop/requirements.in` and run `scripts/interop/lock`.

`.github/workflows/interop.yml` runs automatically on release builds, on PRs carrying the `interop` label, or manually via `gh workflow run interop.yml -R tumbleweedlabs/outpost --ref <branch>`.

## API contract

After changing HTTP API endpoints or schemas, run `make generate-openapi` and commit both [`api/openapi.json`](api/openapi.json) and [`web/src/api/schema.d.ts`](web/src/api/schema.d.ts).

- `make check-openapi` diffs the live CLI OpenAPI dump against `api/openapi.json`, verifies generated TypeScript types, and runs `tsc --noEmit`.
- `make oasdiff BASE=origin/main` runs `scripts/check-api-break` (also part of `contract`). Before the `v1.0.0` tag exists it reports changes against `BASE`; once `v1.0.0` is tagged it fails on any breaking change to `/api/v1` ([ADR-0013](docs/adr/0013-api-contract-delta-sync-streaming-and-versioning.md)).
- `go test ./internal/app -run TestOpenAPIWorkspaceIDIsolation` verifies that every authenticated `{id}` operation has a workspace-isolation test covering authorized access and cross-Workspace denial.
- Share Link policy is exposed as `limits.share_max_lifetime_hours` on `GET /api/v1/me/capabilities`, updated via `shares_max_lifetime_hours` on `PATCH /api/v1/admin/settings`, and bulk-revoked per User via `POST /api/v1/admin/users/{id}/share-links/revoke`.
