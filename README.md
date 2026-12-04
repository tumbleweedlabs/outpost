<img src="assets/icon.svg" width="64" height="64" alt="">

# Outpost

Created in [T3 Code](https://t3.codes).

See the [changelog](CHANGELOG.md) for release and upgrade notes.

See the [account API and Admin recovery guide](docs/account-api.md) for Phase 0 account operations.

Guides for running an Instance:

- [Install](docs/install.md) with Docker Compose or on bare metal with
  systemd, including the reverse proxy and TLS
- [Back up and restore](docs/backup-and-restore.md)
- [Upgrade](docs/upgrade.md)
- [Metrics and health checks](docs/metrics.md)
- [Outbound SMTP and storage warnings](docs/outbound-smtp.md)
- [Settings reference](docs/configuration.md), every setting with its
  environment variable and default
- [Release checklist](docs/release-checklist.md), for maintainers

## Workspace web UI

Run `make build` to compile the production SPA and embed it in the pure-Go
`outpost` binary. Run `./outpost serve` to serve both the web UI and the API.
Fonts, icons, and scripts are served by the Instance. A plain Go build,
including `go test -race ./...`, uses the committed placeholder and can
run without Node or generated assets.

### Live development

`make dev` runs a live Instance with no Docker: the Go backend and the Vite
dev server behind one HTTPS address. It prints the address, which by default
uses this machine's network IP on port 5173 so a phone or another computer
can open it too. A UI edit shows in the browser as you save. A Go edit rebuilds
and restarts the backend in a few seconds; if the build fails, the previous
backend keeps running and the error is printed. A backend that stops by
itself is started again. It needs Go and Node. Previews use `ffmpeg`, `vips` and `pdftoppm` when they are installed.

The data lives in `~/outpost-dev-data` and survives restarts, so you set the
Instance up once. Before the backend applies a migration this data has not
seen, `make dev` saves a snapshot of the whole folder. `make dev-snapshot`
saves one by hand, `make dev-snapshots` lists them, and `make dev-restore`
puts the newest back (`SNAPSHOT=<name>` for another). The five newest are
kept. Stop a `make dev` running in a terminal before you snapshot or restore.

The address is always HTTPS, with a certificate `make dev` signs itself, so
sessions, cookies and origin checks behave as they do on a real Instance.
The first run makes a certificate authority in
`~/outpost-dev-data/.dev/tls` (`ca.crt` and `ca.key`) and keeps it for good:
restarts, restores and a new network address all reuse it, and only the
server certificate is issued again. A browser warns about the address until
its device trusts `ca.crt`. Trust it once per device: on macOS, add it to
Keychain Access and set it to "Always Trust"; on iOS, install it as a
profile, then turn it on under Settings → General → About → Certificate
Trust Settings. To reuse an authority your devices already trust, put its
`ca.crt` and `ca.key` in that folder before the first run. `make dev` uses
an authority it finds there and never replaces one.

On macOS, `make dev-install` starts the live Instance at login from the
checkout it is run in and keeps it running. `make dev-logs` follows its log
and `make dev-uninstall` removes it. Run it from a checkout that stays on
the branch you want to see. The service keeps the `PATH` and the `OUTPOST_*`
settings of the shell that installed it, so run `make dev-install` again to
change them. It also runs the copy of the runner built at install time, so
run `make dev-install` again after an update to `cmd/outpost-dev`, such as
the one that moved the address to HTTPS. One data folder runs one live Instance at a time: with the
service installed, `make dev` needs its own `OUTPOST_DEV_DATA_DIR` and ports.

| Setting                    | Default              | Meaning                                                               |
| -------------------------- | -------------------- | --------------------------------------------------------------------- |
| `OUTPOST_DEV_DATA_DIR`     | `~/outpost-dev-data` | Where the dev data, snapshots and logs live                           |
| `OUTPOST_DEV_HOST`         | `auto`               | Host in the address: `auto` (network IP), `localhost`, or a host name |
| `OUTPOST_DEV_PORT`         | `5173`               | Port of the address                                                   |
| `OUTPOST_DEV_BACKEND_PORT` | `18080`              | Loopback port the backend listens on behind Vite                      |

Signing in with Google needs `OUTPOST_DEV_HOST=localhost` or a host name,
because Google does not redirect to a bare IP address. Register the redirect
with the `https://` address. Other `OUTPOST_*`
settings in the environment reach the backend unchanged. Docker is for
releases, and day-to-day work does not need the image.

To run the two halves yourself, start `npm --prefix web run dev` alongside
an Outpost API. Started this way, Vite serves plain HTTP. It proxies API and
DAV requests to `http://127.0.0.1:8080`, or to `OUTPOST_DEV_BACKEND`. Use the Vite origin as the API's
`OUTPOST_PUBLIC_URL` so cookie-authenticated writes pass the origin check.
Run `npm --prefix web test` for the frontend logic tests.

Open the Instance URL. A fresh Instance opens the first Admin setup screen.
After setup, sign in with your account credentials or a configured identity
provider. User Settings contains appearance, security, sessions, App Passwords,
security activity, and keyboard shortcuts.

Admins can manage Users, issue single-use invite and reset links, and change
operational settings from the Admin area. Registration defaults to invite only.
You can enable open registration from Admin → General. Admin settings show
which fields are managed by environment variables or TOML.

## Docker

To run an Instance, use the release image and the reference stack in
`deploy/`, as [Install](docs/install.md#docker-compose) describes.

The `compose.yaml` at the top of the repository is for development: it builds
the image from your checkout. With Docker and the Compose plugin installed,
run:

```sh
docker compose up --build -d
```

Open `http://localhost:8080` and create the first Admin. Compose publishes the
port on loopback. Set `OUTPOST_HOST_PORT` to change the host port. Data lives
in the `outpost-data` volume, mounted at `/var/lib/outpost`, which plain
`docker compose down` keeps and `--volumes` deletes. If you use a host
directory in its place, give UID/GID `10001:10001` access to it before
starting Outpost.

The image includes FFmpeg, libvips with the libheif/libde265 HEIC decoder,
and Poppler. Outpost runs the media tools as separate processes. See
`/usr/share/doc/outpost/` inside the image for Outpost's license, notices, Go
dependency attributions, and exact Debian source links for the bundled packages.
Debian package license files are under `/usr/share/doc/<package>/copyright`.

`bash scripts/test-docker.sh` needs Docker Compose, curl and jq. It builds
the image and runs it with the dev `compose.yaml`, or with the reference stack
in `deploy/` when you add `--compose reference`, in a disposable Compose
project. It runs `outpost doctor`, tests actual HEIC, TIFF, PDF, and video
previews, and checks setup and sign-in across a restart and container
replacement. It also creates a Calendar event and a Contact, finds them
through search, and reads them over CalDAV and CardDAV with an App Password,
and checks that Mail answers with no Mail Accounts connected.
Set `OUTPOST_IMAGE` to an image tag to test that image instead of building
one. Nothing runs it on a PR. The release workflow runs the image and binary
packaging checks on each architecture before a release is published
([release checklist](docs/release-checklist.md#cut-a-release)).

## Upgrading

See [Upgrade](docs/upgrade.md). Each release's notes in `docs/releases/` list
what changes. See
[upgrading from v0.2.0-alpha](docs/releases/v0.3.0-beta.md#upgrading-from-v020-alpha)
and
[upgrading from v0.1.0-alpha](docs/releases/v0.2.0-alpha.md#upgrading-from-v010-alpha).
An upgrade needs no Mail setup: Email opens empty until a User connects an
account.

## Calendar, Contacts and sync

Calendar and Contacts are ready after setup or upgrade. To sync them with a
native app such as Apple Calendar and Contacts, DAVx⁵ or Thunderbird, create
an App Password in **Settings → Security → App Passwords** and enter the
server URL and username shown there. Apps find the Calendars and Address
Books from `/.well-known/caldav` and `/.well-known/carddav`. Apple devices
need an HTTPS `OUTPOST_PUBLIC_URL`.

Users connect other accounts in **Settings → Sync & DAV**:

- **iCloud, Fastmail or another CalDAV/CardDAV server** with an
  app-specific password, or with OAuth when an Admin has added an OAuth
  application for the provider.
- **Google Calendar and Contacts** after an Admin adds a Google OAuth
  application there. In Google Cloud, create an OAuth client for a web
  application with the redirect URI
  `<OUTPOST_PUBLIC_URL>/api/v1/sync/oauth/callback`, and turn on the Google
  Calendar API and the People API.
- **Published iCalendar feeds** (`https://` or `webcal://`) as read-only
  subscriptions.

Changes sync both ways. Outpost polls about every 3 minutes while a User has
it open and every 20 minutes otherwise; Admins change both in **Instance sync
settings**. Instant Google Calendar updates are off by default and need an
HTTPS `OUTPOST_PUBLIC_URL` on a public host name. When the same item changed
on both sides, Outpost keeps both as a Sync Conflict for the User to settle.
Followed provider collections stay hidden from native apps until the User
turns them on. Feeds and providers on private networks are refused unless an
Admin allows their exact origin in Instance sync settings.

## Mail

Outpost is a mail client, not a mail server. Each User connects their own
mailboxes in **Settings → Mail → Add a Mail Account**, which is also linked
from the Email sidebar. The presets are Gmail, Microsoft 365, Fastmail,
iCloud, Generic IMAP/SMTP and POP3/SMTP. Mail stays on the provider, so
phones and other mail apps keep working beside Outpost.

- **Fastmail, iCloud and most IMAP servers** sign in with an app password
  from the provider. **Test connection** checks the settings before the
  account is saved.
- **Gmail** signs in with Google once an Admin has added a Google OAuth
  application, or with a Google app password. The same Google application
  serves Calendar, Contacts and Mail: in Google Cloud, add the
  `https://mail.google.com/` scope to its consent screen, and keep
  `<OUTPOST_PUBLIC_URL>/api/v1/sync/oauth/callback` as a redirect URI.
- **Microsoft 365 and Outlook.com** only sign in with Microsoft. An Admin
  registers an application in the Microsoft Entra admin center, with the
  account type "Accounts in any organizational directory and personal
  Microsoft accounts" so Outlook.com addresses can sign in too, the
  redirect URI `<OUTPOST_PUBLIC_URL>/api/v1/sync/oauth/callback`, the
  delegated permissions `IMAP.AccessAsUser.All`, `SMTP.Send` and
  `offline_access`, and a client secret, then adds it as a Microsoft 365
  application.

Admins add both kinds under **Settings → Sync & DAV → Provider sign-in
(OAuth)**. A mail server on the same machine that only speaks plain IMAP,
such as a local bridge, can be used through **Advanced TLS & local bridge**;
Outpost allows a plain connection to a loopback address only. How much mail
Outpost keeps on disk is described in [Mail storage](#mail-storage).

Remote images in mail are blocked until the User loads them. They then load
through Outpost's image proxy, which refuses private network addresses. An
Admin can turn the proxy off in **Admin → General → Remote images in mail**,
and images then load straight from the sender's server with no referrer.

`make test-interop` tests the mail client against real Dovecot and Mailpit
servers in Docker (see "Protocol interop" below). Checks against real
providers are in [the release checklist](docs/release-checklist.md#mail-accounts).

## Drive search

Press `Ctrl+K` (`Cmd+K` on macOS) from any Workspace page to search Drive and
Notes alongside shortcuts and navigation. Use `drive:` or `notes:` to search
one pillar, or `>` for commands. Choose **See all in Drive** or **See all in
Notes** to continue the same query in the pillar's full search.

Drive search returns matching excerpts from standalone Markdown, supported
plain-text files up to 2 MiB, and embedded text in PDFs up to 25 MiB. It indexes
up to 256 KiB of extracted text per file in the background. Notes under `Notes/`
appear in Drive search by filename and path. The Docker image includes
`pdftotext`. On a standalone installation, install Poppler to enable PDF body
search, then restart Outpost to index existing PDFs. PDF filenames and other
metadata are searchable without Poppler.

## Drive downloads

Select a file and choose **Download**, or select a folder and choose **Download
folder**. To download the open folder, use **More** → **Download this folder**.
A folder ZIP starts with that folder’s contents and preserves nested paths. Multi-item selections stream as ZIPs. The Workspace root and selections
containing every visible top-level item are unavailable as a single ZIP. You can
still download a named folder when it is the only item at the root. ZIP limits
default to 10,000 entries (including the selected folder and any subfolders)
and 5 GiB of uncompressed files per download. Set
`OUTPOST_DRIVE_ARCHIVE_MAX_ENTRIES` and `OUTPOST_DRIVE_ARCHIVE_MAX_BYTES`, or set
`archive_max_entries` and `archive_max_bytes` in `[drive]` in `outpost.toml`.
Restart Outpost to apply changes. Single-file downloads support HTTP byte ranges
and use the current ETag to validate resumes.

## Drive uploads

Small files upload in a single streaming request up to the advertised simple
upload limit (default 25 MiB, max 100 MiB). Larger files automatically switch to
tus v1.0 resumable chunked uploads (`/api/v1/uploads`) in chunks (default 16 MiB,
max 64 MiB), recovering their saved byte offset through `HEAD` after an
interruption and purging abandoned partial uploads after 24 hours. Set
`OUTPOST_DRIVE_MAX_SIMPLE_UPLOAD_BYTES` and `OUTPOST_DRIVE_TUS_CHUNK_BYTES`, or
set `max_simple_upload_bytes` and `tus_chunk_bytes` in `[drive]` in
`outpost.toml`. Restart Outpost to apply changes.

## Notes storage

Notes shows the Markdown tree under `Notes/` at the Workspace storage root.
The same folder appears in Drive, where you can manage its contents. The
`Notes/` folder itself is protected from rename, move, and Trash operations.
Open Markdown elsewhere in the Workspace directly from Drive. To include a
previously registered folder in Notes after upgrading, move it under `Notes/`
through Drive.

Use the folder tree to browse and select the destination for **New note**.
Create subfolders from the sidebar and move a note with the editor's
**Move note** button. Pinning keeps notes at the top of their list. Notes
remembers your layout and sort choices across sessions. **Created** sorts by
when Outpost first indexed each file.

In **Styled** mode, click a table or hidden comment to edit its Markdown, or
check a task to update its source. Select text to open formatting controls
and press `Alt+F10` to reach them from the keyboard. Type `/` on an empty line
to insert a block. `Ctrl+E` (`Cmd+E` on macOS) switches between Styled and Raw.

Paste a screenshot or drop a file into the editor to attach it. Outpost saves
files in the active Note Folder's `attachments/` subfolder by default. For
standalone Markdown, the default is an `attachments/` folder beside the file.
Outpost inserts links after each upload completes. **User Settings → Notes → Attachments** lets
you use the note's own folder or a custom Drive folder, and choose Obsidian or
relative Markdown image syntax. In Styled mode, click an image to edit its
source. To embed an image already in Drive, choose **Embed Drive image** from
the slash menu or start typing `![[` followed by its name.

Press `/` in Notes to search notes in the Workspace Notes tree by title, heading, tag, alias,
path, or text. Search matches prefixes even when you omit accents and
supports quoted phrases and `-excluded` terms. Narrow the results with
**This folder** or the sidebar **Tags** browser.

Pick a **Templates folder** under **User Settings → Notes** and put ordinary
`.md` files directly in it. Use **New from Template** in the Notes sidebar or
`/template` in the Styled editor. Templates expand `{{title}}`, `{{date}}`
(`YYYY-MM-DD`), and `{{time}}` (24-hour `HH:mm`) in your browser's time zone.

**Today** in the Notes sidebar and Command Palette opens the same
`YYYY-MM-DD.md` for your local date. It uses the Workspace’s `Notes/` folder
by default. In Notes settings you can choose a destination within that folder
and a template to seed each new Daily Note. If the starter goes missing, Today
creates a blank Note. Read-only storage can open an existing Daily Note.

Open notes refresh when storage changes and follow a reconciled move. If both
versions changed, autosave pauses so you can compare them, reload the latest
version, save a Conflict Copy, or confirm an overwrite. A deleted file with
unsaved edits can be recreated at its original location or saved as a copy.
When the original folder is gone, **Save as copy** uses the Drive root.

Keep editing during a brief disconnect. The browser keeps a recovery draft for
the current User and tab for up to 24 hours. Reload the same tab and reopen the
note to recover it. Outpost checks the live version before resuming saves and
clears the recovery draft when the changes save or you discard them.
Signing out explicitly also clears your recovery drafts from that browser.

## Local Drive storage

Drive indexes regular files and folders under `<storage root>/users/<storage_slug>/`
when the Instance starts. The default storage root is `<data.dir>/storage`.
Each new Workspace gets one `Notes/` folder. An upgrade keeps existing storage
slugs and file bytes and saves the pre-migration SQLite snapshot under
`<data.dir>/backups/pre-migration/`. If a file or symlink occupies `Notes/`,
Outpost preserves that item and reports the occupied path in Notes.

Drive watches local directories for changes and runs a full safety check every
15 minutes. It checks every five seconds when filesystem watches are unavailable.
The Drive view shows the current mode, last check, and whether the check failed.
Use **Rescan** to request a check immediately. Drive hides missing items while
it looks for a matching move. It keeps the item ID when it can match a unique
device and inode or file size and content hash within three seconds.

Set an absolute storage root through `OUTPOST_STORAGE_LOCAL_ROOT`,
`[storage] local_root` in `outpost.toml`, or the Admin → General setting.
Outpost reads those sources in that order and applies storage changes at
restart. Create or mount a configured storage directory before starting.
Outpost binds that directory to the Instance using `.outpost-storage-id`.
For an existing Instance, copy the marker and the complete `users/` tree
to the destination before changing the setting. Stop writes before the final
copy and restart. Startup rejects a missing or mismatched marker on a
previously bound Instance. An unmarked legacy root can be adopted in place
when its existing provisioned Workspace directories are present. The database
backup covers metadata. Keep separate backups of the plain file tree and the
Instance Master Key.

To attach a directory, open **Admin → Users → Workspace storage** for its
owner. Enter an existing absolute path on the server where Outpost can read
files and create folders. In Docker, use the path as seen inside the container.
Saving switches the Workspace to that directory and starts a background scan.
Clearing the override switches back to `users/<storage_slug>/`. Both trees stay
in place. Item IDs and Note Folder registrations are scoped to the indexed tree
and are rebuilt when switching directories. The form shows setup information
and requires Admin step-up authentication before saving.

For managed deployments, create the User first and use the storage slug shown
in that form:

```toml
[storage.workspace_local_roots]
alice = "/srv/syncthing/alice"
```

`OUTPOST_WORKSPACE_LOCAL_ROOTS='{"alice":"/mnt/alice"}'` takes precedence over
the TOML entry for Alice. Each declared entry locks that Workspace's setting in
the Admin UI. An empty string locks the Workspace to the Instance default.
Server configuration changes apply after restart. Override directories must
be disjoint from each other, the Instance data directory, and the default
`users/` tree. Outpost resolves symlinks when checking paths.
If the attached directory is missing or an empty mountpoint is present at
startup, Drive reports that Workspace as unavailable and keeps its index.
Restore the original directory before restarting, or explicitly select a
different directory in Admin settings or server configuration.

The main **Drive** link opens the active Workspace root. Open folders from the
listing and use the path at the bottom to return to a parent folder. The sidebar
contains **Recent**, **Starred**, **Shared**, and **Trash**. Recent starts with the
most recently modified files and skips external tool directories. Sort by
Name, Modified, Size, or Type, with folders first. Use **Display** to save a List or Grid layout for the current
folder or set your account default. Photos, Videos, and their subfolders start
in Grid. Use **Details** (or press **I**) to see a selected item's Workspace-relative path
and basic metadata. Stars follow the item when it is moved or renamed.

**Show hidden files** in Display (Ctrl+. or Command+.) remembers your choice.
It includes dotfiles and external tool directories. Discovery always skips
symlinks and transient files. Trash stays outside ordinary views. Files added
externally appear on the next startup scan. HTTP starts while Drive indexes each Workspace.
Drive shows an indexing status until its Workspace scan finishes. A missing
or unreadable Workspace root reports storage unavailable for that Workspace.
The scan keeps previously indexed entries in unreadable subfolders and
continues through the rest of the tree. It also recovers completed files
if an interruption prevents their index update.

Use **New folder** while browsing ordinary folders. The **Upload** menu opens
the file or folder picker. Click an item to select it, Shift-click to select a
range, or Ctrl-click (Command-click on macOS) to toggle individual items. You
can also use the checkboxes. The same selection works in live search results.
Double-click an item or press Enter on its name
to open it. Right-click a row or use **More** for selection actions.
**Rename** and **Share** apply to eligible single items. **Move to…** and
**Copy to…** open a folder picker. You can also drag an item or selection
onto a folder in the listing or footer path. Hold Ctrl or Option while
dropping to copy. Use the **Markdown** search filter to find Markdown anywhere
in Drive.

Drive preserves item IDs when renaming or moving and assigns new IDs to
copies. New names use NFC normalization and reject case-insensitive
collisions, including names created outside Outpost. Folder copies skip
symlinks, transient files, and external tool directories and report the count
of skipped entries. If a storage error interrupts a batch after publication
starts, check both folders before retrying. Completed operations are visible in Drive.

Select one or more items and choose **Move to Trash**. The **Trash** view shows
each original path, total size, and remaining recovery time. **Restore** returns
a whole item to its original location, recreating missing folders and adding a
suffix where needed to avoid overwriting existing files. Restored items keep
their IDs and Drive metadata, including stars. **Delete permanently** and
**Empty Trash** require confirmation.

Outpost stores trashed files inside the Workspace's `.trash/` directory and
tracks their original paths in SQLite. The default recovery period is 30 days.
Set `OUTPOST_DRIVE_TRASH_RETENTION_DAYS` or `trash_retention_days` in `[drive]`
in `outpost.toml` to change the retention for newly trashed items. Outpost
purges expired items during storage checks. Empty Trash leaves entries created
in `.trash/` by external tools alone.

## Drive media previews

Drive Grid and Details display raster thumbnails up to 400 pixels. The
lightbox opens standard images directly. It uses a WebP display preview up to
1920 pixels for HEIC, TIFF, supported camera RAW files, and eligible native
images over 10 MB or 24 megapixels. Generated images apply orientation and
drop EXIF and other original metadata. The lightbox preserves GIF and
animated WebP playback. Thumbnails are still images.

The standalone binary handles JPEG, PNG, GIF, WebP, BMP, AVIF, and embedded
JPEGs in supported DNG, CR2, CR3, NEF, and ARW files. RAW files without a
supported embedded JPEG show a download card. A Linux installation can add
`prlimit` and these optional tools on the Outpost service's `PATH`:

- `vips thumbnail` and `vipsheader` with libheif decoding for HEIC and TIFF.
- `pdftoppm` for PDF page-one covers. PDF.js continues to read the original.
- `ffmpeg` for video posters and `ffprobe` for duration, dimensions, and codec
  metadata. The browser plays supported originals over HTTP byte ranges.

Outpost queues generation after uploads and on demand for externally added
files. Image input is limited to 200 MiB and 100 megapixels. PDF covers accept
up to 200 MiB. Jobs have a 30-second budget. Each helper has an address-space
limit of 1 GiB and an output file limit of 16 MiB. A timeout kills the helper
process group. For video,
each helper can read up to 4 MiB in bounded ranges from the inspected version,
including when the source is on S3. Media that exceeds these limits can still
be downloaded.

Derived data lives under `cache/previews/` in the Instance data directory.
Exclude it from backups. The cache defaults to 2 GiB and evicts
least-recently-used entries first. Set `OUTPOST_DRIVE_PREVIEW_CACHE_BYTES` or
`preview_cache_bytes` in `[drive]` to adjust its size. Outpost uses up to two
workers by default. Set `OUTPOST_DRIVE_PREVIEW_WORKERS` or `preview_workers`
in `[drive]` to use a specific worker count from 1 to 8.

## Mail storage

Outpost keeps a full copy of recent mail from each IMAP Mail Account so it
opens at once. Each User picks how far back in Settings → Mail: the last 30
days, 90 days (the default), a year, or all mail. Older messages keep their
sender and subject and download the rest from the mail server when opened.
Neither marks a message read.

Full messages are stored once per Workspace, compressed, under `cache/mail/`
in the Instance data directory. Each Workspace's copies stay under a cache
limit of 1 GiB by default, and the least recently opened are removed first;
they download again when opened. Set `OUTPOST_MAIL_CACHE_LIMIT_BYTES` or
`cache_limit_bytes` in `[mail]` to change the limit. POP3 mail is never
removed, because the server may no longer have it.

## S3-compatible Drive storage

Set the Instance default in **Admin → Storage** and restart Outpost. An S3
default reads each Workspace from `<prefix>/users/<storage_slug>/`. To attach an
existing bucket prefix to a single Workspace, use **Admin → Users → Workspace
storage** and choose **S3-compatible storage**. The override takes effect
after saving and starts a background scan. Outpost rejects overlapping
Workspace prefixes in the same bucket and reserves the default `users/` tree.
Changing a binding points Drive and Notes at the new location and rebuilds
the Workspace index. Existing bytes stay at their original location.

The Instance default uses environment variables first, then `outpost.toml`,
then settings saved in Admin. For example:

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

Supply the default credentials in Admin or with
`OUTPOST_STORAGE_S3_ACCESS_KEY_ID` and `OUTPOST_STORAGE_S3_SECRET_ACCESS_KEY`.
Other default environment keys are `OUTPOST_STORAGE_BACKEND` and
`OUTPOST_STORAGE_S3_ENDPOINT`, `_REGION`, `_BUCKET`, `_PREFIX`, and
`_PATH_STYLE` under the same `OUTPOST_STORAGE_S3` prefix. Managed Workspace
S3 overrides use `[storage.workspace_s3_overrides.<storage_slug>]` or the
`OUTPOST_WORKSPACE_S3_OVERRIDES` JSON map keyed by storage slug. Use the
same S3 fields plus `access_key_id` and `secret_access_key`. Settings saved
through Admin encrypt both credentials in SQLite.

Workspace assignments require **Read** (`s3:ListBucket` for the effective
prefix and `s3:GetObject` under it). **Write** enables uploads and edits
with `s3:PutObject`. **Delete** requires Write and `s3:DeleteObject`. Trash, restore, rename, and move require both Write
and Delete because they copy and remove the original object. Before saving,
Outpost verifies the selected permissions against the proposed bucket and
prefix. A failed check identifies the operation to fix and leaves the
current assignment active. A 403 means the key is missing a permission,
and the message names it. A blank override prefix selects the bucket root,
subject to the same overlap checks.

Backblaze B2 works for Read, Write and Delete. B2 calls the access key ID
`keyID` and the secret access key `applicationKey`. B2 doesn't support
conditional writes (`If-Match` and `If-None-Match`), so Outpost locks the
object, checks its ETag with `HeadObject`, and then writes. That is safe
against Outpost itself and its own clients: two saves to one file never both
win, and an edit from a stale copy is still refused. It does not protect
against another program writing the same key under the prefix at the same
instant. On B2 the overwritten version stays in the bucket's version history,
so it can be restored there. A permanent delete in Outpost removes the file
from Drive, but B2 only hides it behind a delete marker and keeps its old
versions until the bucket's lifecycle rules remove them. Providers that
support conditional writes keep using them.

iDrive e2 works for Read, Write and Delete as well. It answers some
conditional writes wrongly: a bucket with default encryption refuses to
replace an object even when the request names its current version, and a
delete goes through whatever version it names. Outpost finds this during the
write check and uses the same locked check as on B2, with the same limits.
Nothing needs to be set for it.

The Workspace storage API accepts optional `s3.write` and `s3.delete` flags.
New overrides with both flags omitted are Read-only. Omitting both on an
existing override keeps its policy. Existing overrides keep an omitted flag
when the other is supplied, except disabling Write also clears Delete. Legacy, Instance-default, and
config-managed assignments retain the existing combined PUT/DELETE checks
for write access. Write-only assignments reuse reserved verification objects
under `.outpost/` because their credentials may have no Delete access.
Large uploads also require multipart upload permissions, and a conditional
completion where the provider supports it. A bucket lifecycle rule can abort incomplete multipart uploads.

Drive infers folders from object keys and stores explicit empty folders as
zero-byte trailing-slash markers. Uploads stage locally before publishing
to S3 with a precondition. Move, copy, rename, Trash, restore, and permanent
deletion on S3 appear in **Activity & Uploads**. Outpost publishes and indexes a complete destination
copy before deleting source objects. A failed deletion leaves the destination
recoverable and preserves any source object that changed. Outpost rolls back
unpublished partial copies when it can verify the originals, retries temporary
interruptions, and resumes eligible jobs after a restart. A failed job can be retried from the tray
after the storage failure is resolved. Outpost runs one such operation per
Workspace at a time.

Drive checks active Workspaces every 30 seconds and idle ones every 10
minutes. Use **Rescan** to check immediately. File opens validate against S3
and stream through Outpost, including byte ranges. A uniquely matched size
and ETag can preserve an item's ID when a key moves.

## Local verification

Use the Go version in `go.mod` and Node 26. From a ticket worktree, run:

```sh
make preflight-setup   # first use and after web/package-lock.json changes
make preflight         # both required checks, on this machine
```

On supported Linux hosts that need Chromium system libraries, run
`make preflight-setup PLAYWRIGHT_INSTALL_FLAGS=--with-deps`.
For readable Go output during iteration, use `go test -race ./path/to/package`.
For one job, use `make ci-go` (race-enabled Go suite) or `make ci-contract`
(landing script, contract, web tests, production build, licenses and Chromium).
`make check-land-group` tests `scripts/land-group` against a throwaway
repository and lints it with `shellcheck` when installed; CI requires it.
`make check-renumber-migrations` does the same for `scripts/renumber-migrations`.
`make check-interop-scripts` lints the interop scripts the same way.
`make test-vps-backup` tests `scripts/vps-backup`, which backs up the release
VPS before an upgrade, against a stand-in for Docker.
`make check-new-tests BASE=origin/master` reruns the Go tests a branch adds or
changes with `-race -count=5 -shuffle=on`, and its changed Chromium files with
`--repeat-each=3`, to catch flaky tests before handoff. What passes runs once
more on a busy processor (`scripts/under-load`). It prints a summary
and does nothing when no test changed. `make test-loaded` runs the whole Go
suite and every Chromium scenario once on a busy processor, to chase a test
that fails only on a loaded machine. `make test-check-new-tests` tests that
script against throwaway repositories, as part of the `contract` check. `make oasdiff BASE=origin/master` checks the API for breaking changes (see
"API contract").
Run one browser/build invocation per worktree at a time. Use separate
worktrees for simultaneous runs so binaries and diagnostic files stay isolated.

`make test-smoke` builds the pure-Go binary with the production SPA and uses a
fresh temporary data directory and loopback port for each smoke test. The smoke
tests fail if Chromium requests another HTTP origin. Failed runs retain a trace and
Outpost process logs in `web/test-results/`. The required `contract` check
runs these with Chromium.

### Required checks

`master` requires the `go` and `contract` checks on every pull request. They
run on this Mac, not on GitHub's runners, which bill every minute on this
private repository. Push the branch, then run:

```sh
make ci-local                  # the pushed HEAD
make ci-local COMMIT=<commit>  # any pushed commit
```

`scripts/ci-local` merges the commit with `origin/master` without touching
any checkout, runs every job behind both checks in a Linux container, and
posts `go` and `contract` as commit statuses on the commit, each green only
when every job behind it passed. The container gives the tests a real Linux
filesystem, as on a production server: source and temporary files stay
inside it, and only the repository (read-only) and the log folder are shared
with the Mac. The container image (`scripts/ci-local.Dockerfile`: Go, Node
26, Chromium and its system libraries) is built on first use and again when
the Dockerfile or the Go or Playwright version changes; it keeps the Node 26
release that was newest when it was built. Docker must be running
(`colima start --cpu 10 --memory 24`). `scripts/ci-local --no-post` runs
the jobs and posts nothing. Each job's log is kept in
`~/.cache/outpost-ci-local/<commit>-<time>/`, and the end of each failing
job's log is printed.

| Check      | Jobs behind it                                     | Run one by hand                                   |
| ---------- | -------------------------------------------------- | ------------------------------------------------- |
| `go`       | `go-vet`, `go-rest`, `go-app-1` to `go-app-6`      | `make ci-go-vet`, `make ci-go-rest`, `make ci-go-app SHARD=2/6` |
| `contract` | `contract-checks`, `e2e`                           | `make ci-contract-checks`, `make ci-e2e`          |

`.github/workflows/ci.yml` runs the same jobs on GitHub's runners when
started by hand (`gh workflow run ci.yml --ref <branch>`, after merging
`origin/master` into the branch), as a fallback for when this Mac can't, and
posts the two statuses itself. There `internal/app` runs in four slices and the
Chromium scenarios in three, each on its own runner.

`go-app` is `internal/app`, the slowest package, in slices.
`scripts/go-test-shard` lists the package's tests, sorts them by name and
deals them out in turn, so a new test joins a slice with no list to keep.
`make test-go-test-shard` checks that script. On GitHub's runners Playwright
deals the scenario files out between the `e2e` slices the same way.

## Notices, seeding and the load gate

`NOTICE` and the files in `notices/` list the licenses of every Go and web
dependency that ships in the binary. After adding or upgrading a dependency,
run `make generate-notices` and commit what changes. It builds the web app
first. `make check-notices` fails when the committed files are out of date,
and runs with `make check-licenses` in the required `contract` check. A
release build refuses to start without them.

`cmd/outpost-seed` fills a data directory with the Reference Workspace
([ADR-0017](docs/adr/0017-phased-mvp-build-sequence-and-testing-strategy.md)):
about 10,000 emails, 5,000 Drive files, 1,000 Notes, 2,000 events and 2,000
Contacts, with mail served by a throwaway fake mail server unless you pass
`-imap-addr`. Use it to try the app with a realistic amount of data:

```sh
go run ./cmd/outpost-seed -data-dir /tmp/outpost-seed
```

Flags such as `-emails` and `-files` change the counts (0 skips that kind),
and `-seed` makes a different but repeatable set. Run it with `-h` for the
rest.

`make load-gate` builds Outpost, the seeder and the fake mail server, seeds a
Reference Workspace, and checks idle memory and start-up time against fixed
limits and list and search speed against this machine's entry in
`internal/loadgate/baseline.json`. The release workflow
runs it on every release. `make load-gate LOADGATE_ARGS=-record` records a new
entry; see
[the load-gate baseline](docs/release-checklist.md#the-load-gate-baseline).

## Protocol interop (DAV and mail)

The required checks test CalDAV, CardDAV, IMAP, SMTP and POP3 against in-process
fixtures only. `make test-interop` also tests them against real programs:

- Outpost's sync client against a [Radicale](https://radicale.org) server:
  discovery, calendar and address book properties, conditional writes,
  incremental sync, and two-way Calendar and Contacts sync through an Outpost
  Instance, including conflicts.
- Outpost's own DAV server against the
  [vdirsyncer](https://vdirsyncer.pimutils.org) client: discovery, the first
  download, changes in both directions, and a repeat sync that changes
  nothing. vdirsyncer does not use incremental sync (`sync-collection`) or
  send stale `If-Match` writes, so the in-process fixtures and the release
  checklist cover those parts of the server.
- Outpost's mail client against pinned [Dovecot](https://www.dovecot.org)
  (IMAP and POP3) and [Mailpit](https://mailpit.axllent.org) (sandboxed SMTP)
  Docker containers: TLS/STARTTLS/STLS and certificate pinning, first and
  incremental sync (`QRESYNC`/`CONDSTORE`), `IDLE`, flag and `MOVE` write-back,
  folder create/rename/delete (including non-ASCII and `&` names), drafts sync,
  SMTP submission with `Sent` append, POP3 retention (`keep`, `days`,
  `immediate`), and remote `SEARCH` (ASCII and UTF-8).

It needs `python3` with `venv` (for Radicale and vdirsyncer) and a running
Docker daemon (for Dovecot and Mailpit). The first run installs the Python
versions pinned in `scripts/interop/requirements.txt`, checked against their
hashes, into `~/.cache/outpost/interop` (or `$OUTPOST_INTEROP_CACHE`) and pulls
the digest-pinned Dovecot and Mailpit images. Later runs reuse them, and the
suite runs in under a minute. Everything binds loopback ports only, uses
throwaway test accounts, and never sends mail outside the container. The tests
use the `interop` build tag, so plain `go test ./...` never builds them.
`make ci-go` type-checks them. To change a pinned DAV version, edit
`scripts/interop/requirements.in` and run `scripts/interop/lock`. The lock
leaves out releases from the last seven days.

The `Protocol interop` workflow (`.github/workflows/interop.yml`) runs
`make test-interop` as a gate in every release build, and on a pull request from this repository
when someone adds the `interop` label, and again on each push while the label
stays. Nothing runs it on a schedule. A spec that touches sync, DAV server or
mail code runs `make test-interop` locally before its PR opens, or adds the
label (`AGENTS.md`, "Testing"). It is not a required check. To run it by hand on
a branch, use `gh workflow run interop.yml -R tumbleweedlabs/outpost --ref <branch>`.

Real calendar, contacts and mail apps are checked by hand before a release with
[the release checklist](docs/release-checklist.md).

## Direct TLS

Set `OUTPOST_TLS_CERT_FILE` and `OUTPOST_TLS_KEY_FILE` to the PEM certificate chain and
private key, and set `OUTPOST_PUBLIC_URL` to the Instance's `https://` URL. With
that configuration, `outpost serve` terminates TLS and sends
`Strict-Transport-Security: max-age=31536000`.

To renew, update the certificate and key at their configured paths. Outpost
checks both modification times every second. Send `SIGHUP` to trigger an immediate
reload, including when your renewal tool preserves timestamps. New TLS
connections use the replacement once both files form a valid pair. If loading
fails, Outpost logs the error and keeps serving the previous pair while it
retries. On `SIGINT` or `SIGTERM`, Outpost closes SSE streams, stops claiming new
jobs, and gives active requests and jobs up to 10 seconds to drain. Outpost
then cancels unfinished work and allows two more seconds for cleanup before
exiting with an error if work is still blocked.

## Share Link governance

In **Admin → General**, set the maximum Share Link lifetime in whole hours.
Outpost caps every new or edited link at that many hours from the save time,
using an earlier expiration when one is set. Existing links keep their current
expiration until edited. Use `0` to disable the cap.

Set `OUTPOST_SHARES_MAX_LIFETIME_HOURS` or `[shares] max_lifetime_hours` in
`outpost.toml` to manage the setting outside the UI. Environment variables take
precedence over TOML, then the value saved in Admin settings.

In **Admin → Users**, **Revoke all Share Links** permanently ends access to a
User’s existing links, including unlocked links. The action requires recent
Step-up Re-authentication and records a metadata-only audit event.

## API contract

Run `npm --prefix web ci` once to install the locked web dependencies. After
changing the API, run `make generate-openapi` and commit both
[`api/openapi.json`](api/openapi.json) and
[`web/src/api/schema.d.ts`](web/src/api/schema.d.ts). The web client imports the
generated paths into `openapi-fetch`.

Share Link policy is available as `limits.share_max_lifetime_hours` in
`GET /api/v1/me/capabilities`. Admins set it with `shares_max_lifetime_hours`
in `PATCH /api/v1/admin/settings` and can revoke a User’s existing Share Links
with `POST /api/v1/admin/users/{id}/share-links/revoke`.

- `make check-openapi` compares the live CLI dump with the committed OpenAPI
  document, checks the generated types, and runs `tsc --noEmit`.
- `make oasdiff BASE=origin/master` checks the API for breaking changes
  (`scripts/check-api-break`), and runs in the required `contract` check.
  Until the `v1.0.0` tag exists it compares with `BASE` and only reports.
  Once the tag exists it compares with `v1.0.0` and fails on any breaking
  change. There is no list of allowed exceptions. A deliberate break is made
  before `v1.0.0` and listed in that release's notes. After it, `/api/v1`
  only grows: a breaking change goes in `/api/v2` or a new route, and the old
  one is marked with `Deprecation` and `Sunset` headers
  ([ADR-0013](docs/adr/0013-api-contract-delta-sync-streaming-and-versioning.md)).
  `make test-check-api-break` tests the script.
- `go test ./internal/app -run TestOpenAPIWorkspaceIDIsolation` checks the
  CLI dump for authenticated `{id}` operations and requires a corresponding
  isolation case for each HTTP method and path. Add a case with a real resource,
  an authorized success, and a denied request from another Workspace when you
  add such an operation.
