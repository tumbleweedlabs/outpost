# Upgrade Outpost

An upgrade replaces the program and keeps the data. Outpost upgrades its own
database on the first start of the new version, and saves a copy of the old
database before it does.

## Before you upgrade

1. Read the release notes on the GitHub Release, or in
   [`docs/releases/`](releases/), for anything the release asks you to do.
2. Take a database archive:

   ```sh
   # Docker Compose
   docker compose exec outpost outpost backup

   # Bare metal (see install.md, "Running commands on bare metal")
   outpost-run backup
   ```

   Versions before `v1.0.0` have no `outpost backup`. For those, stop Outpost
   and copy the whole data directory instead.
3. Make sure you have a copy of the Master Key
   ([Back up and restore](backup-and-restore.md#the-master-key)).

## Docker Compose

The reference stack runs the image named by `OUTPOST_IMAGE` in `.env`, or
`ghcr.io/tumbleweedlabs/outpost:release` when it is not set. `release` always
points at the newest published release; `v1.0.0` and the other version tags
never move.

1. If `.env` pins a version, change `OUTPOST_IMAGE` to the new tag.
2. Pull and restart:

   ```sh
   docker compose pull outpost
   docker compose up -d
   ```

Compose stops the old container before it starts the new one. Outpost locks
its data directory, so two containers can never run on the same volume.

### Moving from a source checkout

If you ran Outpost with `docker compose up --build` from a checkout, your data
is in a volume named `<checkout folder>_outpost-data`. The reference stack
uses the same volume when it runs under the same Compose project name: set
`COMPOSE_PROJECT_NAME` in `.env` to the checkout folder's name. Check with
`docker volume ls` before starting, so you do not start an empty Instance.

## Bare metal

1. Download and check the new archive, as in
   [Install](install.md#bare-metal-with-systemd).
2. Replace the binary and restart:

   ```sh
   sudo systemctl stop outpost
   sudo install -m 0755 "outpost-$TAG-linux-$ARCH/outpost" /usr/local/bin/outpost
   sudo systemctl start outpost
   ```

3. Compare the new release's `deploy/systemd/outpost.service` with
   `/etc/systemd/system/outpost.service`. If it changed, install it again and
   run `sudo systemctl daemon-reload`. Your `systemctl edit` overrides are
   kept separately and stay in place.

## After the upgrade

- Check the running version:

  ```sh
  curl -s https://outpost.example.com/api/v1/meta | jq -r .server_version
  ```

- Run `outpost doctor`.
- Sign in and open a few files, events and messages.

If the new version changed the database, the old one is saved in
`<data directory>/backups/pre-migration/outpost-pre-migration-v<old schema>-<time>.db`.
The newest 5 are kept.

## Going back to the old version

Outpost does not undo database changes, and an older version is not built to
run on a database a newer one has upgraded. To go back, put back the database
from before the upgrade, using the old version.

From `v1.0.0` on, restore the archive you took before upgrading, with the old
version's `outpost restore`:

```sh
# Docker Compose: set OUTPOST_IMAGE in .env to the old tag first
docker compose stop outpost
docker compose run --rm --no-deps outpost restore \
  /var/lib/outpost/backups/manual/outpost-backup-<time>.tar.gz
docker compose up -d
```

On bare metal, stop the service, put the old binary back, run
`outpost-run restore <archive>`, and start the service.

To go back to a version before `v1.0.0`, which has no `outpost restore`, stop
Outpost and put back the data directory you copied. Or use the automatic copy:
leave the Master Key and storage in place, delete `outpost.db`,
`outpost.db-wal` and `outpost.db-shm` in the data directory, and copy the
pre-migration snapshot to `<data directory>/outpost.db`.

Either way, anything created in the database after the upgrade is lost. Files
added to Drive since then stay in storage, and Drive finds them again when it
next scans.
