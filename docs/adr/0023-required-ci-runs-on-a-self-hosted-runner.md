---
status: accepted
---

# Required CI runs on a self-hosted runner

[ADR-0022](0022-each-ticket-lands-as-its-own-pr.md) has each ticket land as its own PR, so every ticket pays for at least one full CI run, and every merge makes the other open PRs run again. On a 4-vCPU GitHub-hosted runner the race-enabled `go` job takes about 17 minutes end to end and `contract` about 7, and both count against Actions minutes. The development machine has 20 cores and warm caches, and runs the same Go suite in about 3 minutes.

## Decision

- **The required `go` and `contract` jobs run on two self-hosted runners on the development machine**, `outpost-ci-1` and `outpost-ci-2`, so the two jobs of one PR run in parallel. `scripts/ci-runner/install.sh` sets them up and `scripts/ci-runner/uninstall.sh` removes them. Both run the same `make` targets as local preflight.
- **The `CI_RUNS_ON` repository variable picks the runner.** With `CI_RUNS_ON='["self-hosted","outpost"]'` the jobs run on the development machine. When the variable is deleted they fall back to `ubuntu-latest`. When the machine is off or the runners are down, deleting the variable keeps PRs moving. `docker.yml` stays on hosted runners.
- **The runners keep their caches on disk.** `GOCACHE`, `GOMODCACHE`, the npm cache and Playwright's browsers live in `/var/lib/outpost-ci`, and so does `TMPDIR`, because `/tmp` is RAM-backed here. `setup-go` and `setup-node` caching and Playwright's `--with-deps` apt install apply only on hosted runners. The host is Arch Linux, so the installer checks that Chromium launches and prints any missing Arch packages instead.
- **CI gets priority over agent work.** The runners run in their own top-level `outpostci.slice`, a systemd group beside `user.slice` with twice its CPU weight. (A dash in a slice name means nesting, so `outpost-ci.slice` would sit inside `outpost.slice` and compete with nothing.) `GOMAXPROCS` stays unset.

## Security boundary

A self-hosted runner executes whatever code a PR's workflow runs, on this machine. That is acceptable only because:

- the repository is private, and only its owner can push branches or open PRs;
- jobs run as `outpost-ci`, a system user with no sudo rights and no login shell;
- the systemd unit hides `/home`, `/root` and `/run/user` from jobs (`ProtectHome=yes`), hides other users' processes (`ProtectProc=invisible`), makes the rest of the filesystem read-only except the runner's home (`ProtectSystem=strict`), and blocks privilege escalation (`NoNewPrivileges=yes`);
- the installer never writes as root inside directories the runner user owns, and never puts the owner's GitHub token or a registration token on a command line, where any local process could read it.

Jobs can still reach services listening on localhost and abstract Unix sockets, because the runners share the host network. That is accepted under the same trust model.

**Remove the runners before making the repository public or adding outside collaborators.** Delete `CI_RUNS_ON`, then run `scripts/ci-runner/uninstall.sh`. A public repository or an outside contributor could otherwise run arbitrary code on the development machine.

## Considered options

- **Stay on hosted runners and make the suite faster**, for example by splitting the Go job across runners or building the `cmd/outpost` test binary once. Rejected: it spends more Actions minutes, and the suite is slow mostly because a 4-vCPU runner starts with cold caches.
- **Larger hosted runners.** Rejected: they cost money per minute and still start cold.
- **One self-hosted runner.** Rejected: `go` and `contract` would queue behind each other, nearly doubling wall time.
- **Run jobs in a container on the runner.** Rejected for now: it adds an image to maintain and would lose the warm caches unless they were mounted in. The unprivileged user and systemd sandboxing cover a private, single-pusher repository.

## Consequences

- Required CI uses no Actions minutes while `CI_RUNS_ON` is set, and a PR's checks take minutes, not a quarter of an hour.
- CI depends on the development machine being on. When it isn't, checks stay queued until the runners return or `CI_RUNS_ON` is deleted.
- The runners update themselves after registration. The installer pins and checksums only the release it first downloads.
- `shellcheck` must be installed system-wide, because the runner user's `PATH` is the system `PATH` and the `contract` job requires it.
