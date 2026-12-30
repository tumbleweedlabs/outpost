OPENAPI := api/openapi.json
BASE ?= origin/main
GO_LICENSES := Apache-2.0,BSD-2-Clause,BSD-3-Clause,ISC,MIT,MIT-0,MPL-2.0
GO_LICENSES_TOOL := github.com/google/go-licenses/v2@v2.0.1
# Set OUTPOST_GO_LICENSES_BIN to reuse a pre-installed pinned go-licenses binary
# across check-licenses and check-notices instead of recompiling it per step.
OUTPOST_GO_LICENSES_BIN ?=
# go-licenses v2's classifier does not recognize MIT-0 ("MIT No Attribution") in
# github.com/segmentio/asm; cmd/outpost-notices verifies its verbatim MIT-0
# LICENSE text directly during check-notices.
GO_LICENSES_IGNORE := --ignore github.com/segmentio/asm
# Set OUTPOST_PREBUILT=1 (used in CI after downloading the build-binaries
# artifact) to reuse prebuilt ./outpost* binaries and web/build instead of
# recompiling. Local runs leave it unset so they never accidentally reuse
# stale binaries.
OUTPOST_PREBUILT ?=
OUTPOST_PREBUILT_ENABLED := $(filter 1 true yes,$(OUTPOST_PREBUILT))
PREBUILT_BINARIES := outpost outpost-fakemail outpost-push-relay outpost-fakepush outpost-fakes3

.PHONY: generate-openapi check-openapi check-openapi-spec generate-config-docs check-config-docs oasdiff docs-screenshots

generate-openapi:
	@tmp=$$(mktemp "$(OPENAPI).XXXXXX"); trap 'rm -f "$$tmp"' EXIT; \
		go run ./cmd/outpost openapi dump > "$$tmp" && mv "$$tmp" "$(OPENAPI)"
	npm --prefix web run generate:api

check-openapi-spec:
ifneq ($(OUTPOST_PREBUILT_ENABLED),)
	@test -x ./outpost || { echo "OUTPOST_PREBUILT is set but ./outpost is missing or not executable" >&2; exit 1; }
	@tmp=$$(mktemp); trap 'rm -f "$$tmp"' EXIT; \
		./outpost openapi dump > "$$tmp" && diff -u "$(OPENAPI)" "$$tmp"
else
	@tmp=$$(mktemp); trap 'rm -f "$$tmp"' EXIT; \
		go run ./cmd/outpost openapi dump > "$$tmp" && diff -u "$(OPENAPI)" "$$tmp"
endif

check-openapi: check-openapi-spec
	npm --prefix web run check:api
	npm --prefix web run typecheck

# docs/configuration.md is generated from the settings schema in internal/config.
generate-config-docs:
	@tmp=$$(mktemp docs/configuration.md.XXXXXX); trap 'rm -f "$$tmp"' EXIT; \
		go run ./cmd/outpost config docs > "$$tmp" && mv "$$tmp" docs/configuration.md

check-config-docs:
ifneq ($(OUTPOST_PREBUILT_ENABLED),)
	@test -x ./outpost || { echo "OUTPOST_PREBUILT is set but ./outpost is missing or not executable" >&2; exit 1; }
	@tmp=$$(mktemp); trap 'rm -f "$$tmp"' EXIT; \
		./outpost config docs > "$$tmp" && diff -u docs/configuration.md "$$tmp" || \
		{ echo "docs/configuration.md is out of date: run make generate-config-docs" >&2; exit 1; }
else
	@tmp=$$(mktemp); trap 'rm -f "$$tmp"' EXIT; \
		go run ./cmd/outpost config docs > "$$tmp" && diff -u docs/configuration.md "$$tmp" || \
		{ echo "docs/configuration.md is out of date: run make generate-config-docs" >&2; exit 1; }
endif

# Captures README (and, when WIKI_DIR is set, GitHub Wiki) screenshots from a
# freshly seeded throwaway Showcase Workspace, writing only changed images.
docs-screenshots:
	scripts/docs-screenshots $(if $(WIKI_DIR),--wiki-dir "$(WIKI_DIR)") $(if $(README_DIR),--readme-dir "$(README_DIR)") $(DOCS_SCREENSHOTS_ARGS)

oasdiff:
	scripts/check-api-break --base "$(BASE)" --spec "$(OPENAPI)"

.PHONY: build build-binary verify-prebuilt-binaries verify-prebuilt-web build-release test-smoke check-bundle check-licenses check-licenses-push-relay

build:
	npm --prefix web ci
	$(MAKE) build-binary

build-binary:
	npm --prefix web run build
	CGO_ENABLED=0 go build -tags webui -o outpost ./cmd/outpost
	CGO_ENABLED=0 go build -o outpost-fakemail ./cmd/outpost-fakemail
	CGO_ENABLED=0 go build -o outpost-push-relay ./cmd/outpost-push-relay
	CGO_ENABLED=0 go build -o outpost-fakepush ./cmd/outpost-fakepush
	CGO_ENABLED=0 go build -o outpost-fakes3 ./cmd/outpost-fakes3

verify-prebuilt-binaries:
	@for bin in $(PREBUILT_BINARIES); do \
		test -x "./$$bin" || { echo "verify-prebuilt-binaries: missing or non-executable ./$$bin" >&2; exit 1; }; \
	done

verify-prebuilt-web:
	@test -f web/build/.vite/manifest.json || { echo "verify-prebuilt-web: missing web/build/.vite/manifest.json" >&2; exit 1; }
	@test -f web/build/.vite/bundle-modules.json || { echo "verify-prebuilt-web: missing web/build/.vite/bundle-modules.json" >&2; exit 1; }
	@test -f web/build/.vite/third-party-licenses.json || { echo "verify-prebuilt-web: missing web/build/.vite/third-party-licenses.json" >&2; exit 1; }

# Builds the three standalone static binaries, the notices bundle and SHA256SUMS.
# Example: make build-release TAG=v1.0.0-rc.1 [OUT=bin/release/v1.0.0-rc.1] [TARGETS=linux/amd64]
build-release:
	@test -n "$(TAG)" || { echo "Usage: make build-release TAG=v1.0.0-rc.1 [OUT=<dir>] [TARGETS=<os/arch,...>]" >&2; exit 2; }
	scripts/build-release --tag "$(TAG)" $(if $(OUT),--out "$(OUT)") $(if $(TARGETS),--targets "$(TARGETS)")

# Seeded-Workspace load gate (ADR-0017) against this machine's release binary.
# Release candidates run it in release.yml; this runs it by hand. Pass flags
# with LOADGATE_ARGS (for example LOADGATE_ARGS=-record).
.PHONY: load-gate perf-web
LOADGATE_TAG := v0.0.0-dev.loadgate
LOADGATE_TARGET = $(shell go env GOOS)-$(shell go env GOARCH)
load-gate:
	scripts/build-release --tag $(LOADGATE_TAG) --targets $(subst -,/,$(LOADGATE_TARGET)) --skip-notices --skip-checksums --out bin/loadgate
	tar -xzf bin/loadgate/outpost-$(LOADGATE_TAG)-$(LOADGATE_TARGET).tar.gz -C bin/loadgate
	CGO_ENABLED=0 go build -trimpath -o bin/loadgate/ ./cmd/outpost-fakemail ./cmd/outpost-seed ./cmd/outpost-loadgate
	bin/loadgate/outpost-loadgate -outpost bin/loadgate/outpost-$(LOADGATE_TAG)-$(LOADGATE_TARGET)/outpost \
		-fakemail bin/loadgate/outpost-fakemail -seed bin/loadgate/outpost-seed $(LOADGATE_ARGS)

# Runs the Playwright Reference Workspace idle + throttled (6x CPU / Fast 3G)
# performance matrix (ADR-0040 / nightly-perf.yml). Override output or seed
# flags via PERF_OUT and PERF_WEB_ARGS.
perf-web:
	scripts/run-web-perf --out "$(or $(PERF_OUT),bin/perf/web-perf-results.json)" $(PERF_WEB_ARGS)

test-smoke: $(if $(OUTPOST_PREBUILT_ENABLED),verify-prebuilt-binaries,build-binary)
	npm --prefix web run test:e2e

# Run after build-binary so web/build and its .vite manifest already exist (zero extra Vite build).
check-bundle:
	npm --prefix web run check:bundle

# Checks Go third-party licenses for the standalone Push Relay binary (reused by push-relay-release.yml).
check-licenses-push-relay:
ifneq ($(strip $(OUTPOST_GO_LICENSES_BIN)),)
	@test -x "$(OUTPOST_GO_LICENSES_BIN)" || { echo "OUTPOST_GO_LICENSES_BIN is set but '$(OUTPOST_GO_LICENSES_BIN)' is missing or not executable" >&2; exit 1; }
	CGO_ENABLED=0 "$(OUTPOST_GO_LICENSES_BIN)" check --allowed_licenses=$(GO_LICENSES) $(GO_LICENSES_IGNORE) ./cmd/outpost-push-relay
else
	CGO_ENABLED=0 go run $(GO_LICENSES_TOOL) check --allowed_licenses=$(GO_LICENSES) $(GO_LICENSES_IGNORE) ./cmd/outpost-push-relay
endif

# Run after build-binary so Go can load the production embed.FS package.
check-licenses: check-licenses-push-relay
ifneq ($(strip $(OUTPOST_GO_LICENSES_BIN)),)
	@test -x "$(OUTPOST_GO_LICENSES_BIN)" || { echo "OUTPOST_GO_LICENSES_BIN is set but '$(OUTPOST_GO_LICENSES_BIN)' is missing or not executable" >&2; exit 1; }
	CGO_ENABLED=0 GOFLAGS=-tags=webui "$(OUTPOST_GO_LICENSES_BIN)" check --allowed_licenses=$(GO_LICENSES) $(GO_LICENSES_IGNORE) ./cmd/outpost
else
	CGO_ENABLED=0 GOFLAGS=-tags=webui go run $(GO_LICENSES_TOOL) check --allowed_licenses=$(GO_LICENSES) $(GO_LICENSES_IGNORE) ./cmd/outpost
endif
	npm --prefix web run check:licenses
	npm --prefix mobile run check:licenses

.PHONY: generate-notices check-notices check-vulns

generate-notices:
	npm --prefix web run build
	go run ./cmd/outpost-notices generate

check-notices:
ifneq ($(OUTPOST_PREBUILT_ENABLED),)
	@test -d web/build || { echo "OUTPOST_PREBUILT is set but web/build is missing" >&2; exit 1; }
	@test -f web/build/.vite/third-party-licenses.json || { echo "OUTPOST_PREBUILT is set but web/build/.vite/third-party-licenses.json is missing" >&2; exit 1; }
else
	@test -d web/build || npm --prefix web run build
endif
	go run ./cmd/outpost-notices check

# Scans Go dependencies for reachable vulnerabilities and audits web and mobile production dependencies.
check-vulns:
	scripts/check-vulns

.PHONY: dev dev-snapshot dev-restore dev-snapshots dev-install dev-uninstall dev-logs dev-address

# The live development Instance: the Go backend and Vite behind one address,
# with no Docker. UI edits hot-reload and Go edits restart the backend. Its
# settings are the OUTPOST_DEV_* variables (`go run ./cmd/outpost-dev help`).
dev:
	@go build -o bin/outpost-dev ./cmd/outpost-dev && exec bin/outpost-dev run

# Copies of the dev data. `make dev-restore SNAPSHOT=<name>` picks one;
# without a name it restores the newest.
dev-snapshot:
	go run ./cmd/outpost-dev snapshot

dev-restore:
	go run ./cmd/outpost-dev restore $(SNAPSHOT)

dev-snapshots:
	go run ./cmd/outpost-dev snapshots

# macOS: start the live Instance at login from this checkout and keep it running.
dev-install:
	go run ./cmd/outpost-dev install

dev-uninstall:
	go run ./cmd/outpost-dev uninstall

dev-logs:
	tail -n 200 -f "$${OUTPOST_DEV_DATA_DIR:-$$HOME/outpost-dev-data}/.dev/dev.log"

dev-address:
	@go run ./cmd/outpost-dev address

.PHONY: preflight-setup fmt lint ci-go ci-go-vet test-ci-go-vet ci-go-rest ci-go-app ci-go-drive ci-contract ci-contract-checks ci-contract-scripts ci-contract-web ci-contract-web-typecheck ci-contract-web-lint ci-contract-web-test ci-contract-artifacts ci-mobile-checks ci-mobile-static ci-mobile-unit ci-drive-checks ci-drive-macos-checks drive-macos-generate drive-macos-test-unsigned drive-macos-build-signed check-node-version test-check-node-version check-js-tool-versions test-check-js-tool-versions check-root-hygiene test-check-root-hygiene check-drive-offline-contract check-drive-packaging-pins test-drive-packaging-pins test-drive-compat check-repo-contracts test-repo-contracts ci-e2e refresh-ci-weights test-refresh-ci-weights test-go-test-shard test-e2e-shard test-ci-plan test-gocache-trim test-prune-ci-caches test-interop interop-setup check-interop-scripts check-new-tests check-new-tests-fast test-check-new-tests pre-pr test-pre-pr pre-mobile-release test-report-flakes test-report-perf-drift test-loaded test-build-release test-ghcr-manifest test-updates-release test-plan-vps-edge test-check-vulns test-check-api-break test-release-upgrade test-mobile-compat test-mobile-cd-workflows test-run-mobile-e2e lint-scripts test-lint-scripts lint-workflows preflight

# Set PLAYWRIGHT_INSTALL_FLAGS=--with-deps on Linux hosts that need Chromium system libraries.
preflight-setup:
	npm --prefix web ci
	npm --prefix web exec -- playwright install $(PLAYWRIGHT_INSTALL_FLAGS) --only-shell chromium

# Vet first so malformed struct tags and similar mistakes fail CI.
# Stream test events and give Go time to print timeout stacks before CI cancels the job.
# internal/app takes about 11 minutes here and over 30 on GitHub's runner; 60m leaves room.
# The interop vet only type-checks the real-server tests, so a renamed helper
# breaks this pass instead of the interop run.
# Skip Go's checkptr runtime verifier only on third-party transpiled C SQLite
# (modernc.org/...) where ccgo pointer math burns >50% of -race CPU. Outpost's
# own packages still run full -race and checkptr=1.
GO_RACE_FLAGS = -race -gcflags='modernc.org/...=-d=checkptr=0'

ci-go: ci-go-vet
	go test $(GO_RACE_FLAGS) -json -timeout=60m ./...

# GitHub runs the Go suite as several jobs side by side
# (.github/workflows/ci.yml): the vets, internal/app in slices, internal/drive
# in slices, and every other package. Together they cover what ci-go covers.
# gofmt -s -l is enforced strictly everywhere (never warn-and-skip).
# golangci-lint follows the external-binary convention: fail hard when CI is
# set, warn and skip locally only when golangci-lint is absent, and fail
# locally whenever an installed golangci-lint reports violations.
ci-go-vet:
	@set -e; \
	unformatted=$$( \
		git rev-parse --is-inside-work-tree >/dev/null; \
		git ls-files -z --cached --others --exclude-standard '*.go' ':!internal/db/sqlcgen/**' ':!testdata/**' ':!**/testdata/**' | \
		xargs -0 sh -c 'if [ "$$#" -gt 0 ]; then gofmt -s -l "$$@"; fi' _); \
	if [ -n "$$unformatted" ]; then \
		printf 'Unformatted Go files (run make fmt):\n%s\n' "$$unformatted" >&2; \
		exit 1; \
	fi
	go vet ./...
	go vet -tags=interop $(INTEROP_PACKAGES)
	scripts/check-repo-contracts --only go-tests
	@if command -v golangci-lint >/dev/null 2>&1; then \
		golangci-lint run ./... && \
		golangci-lint run --build-tags=interop $(INTEROP_PACKAGES); \
	elif [ -n "$$CI" ]; then \
		echo "golangci-lint is required in CI" >&2; exit 1; \
	else \
		echo "golangci-lint not found; skipping Go lint (CI runs it; install with 'brew install golangci-lint')" >&2; \
	fi

# Lints scripts/ci-go-vet.test.sh and verifies make ci-go-vet's missing-binary
# fallback locally vs. fail-hard behavior under CI and Go vet workflow wiring.
test-ci-go-vet:
	scripts/ci-go-vet.test.sh

# Packages slow enough to need slicing.
GO_SLICED_PACKAGE = ./internal/app/
GO_DRIVE_PACKAGE = ./internal/drive/

# Extra flags appended to ci-go-app, ci-go-drive, and ci-go-rest (for example
# GO_TEST_EXTRA='-shuffle=on -count=2' in nightly-flake.yml).
GO_TEST_EXTRA ?=

# Per-shard go test timeout. Tightened from 30m to 15m so hung PR tests fail
# fast while still giving Go room to print full goroutine timeout stacks before
# GitHub Actions cancels the job (ci.yml sets timeout-minutes: 25). Nightly
# multi-repeat runs override GO_TEST_TIMEOUT=30m (with timeout-minutes: 40).
GO_TEST_TIMEOUT ?= 15m

# Duration weights for longest-first bin-packing across CI shards. Set empty to
# force unweighted round-robin.
GO_REST_WEIGHTS ?= scripts/ci-weights/go-rest.tsv
GO_APP_WEIGHTS ?= scripts/ci-weights/go-app.tsv
GO_DRIVE_WEIGHTS ?= scripts/ci-weights/go-drive.tsv
E2E_SHARD_WEIGHTS ?= scripts/ci-weights/e2e.tsv

# Every package except the sliced ones. With SHARD=2/4, runs one balanced slice
# of the remaining packages; without SHARD, runs all of them. Set
# GO_REST_PACKAGES=<csv> to restrict sharding to a planned subset of packages.
# -count=1 sits before $(GO_TEST_EXTRA) so warm rolling GOCACHE entries reuse
# compiled packages without returning (cached) test results while nightly
# GO_TEST_EXTRA='-shuffle=on -count=N' still overrides -count cleanly.
ci-go-rest:
	scripts/go-test-shard --packages --exclude /internal/app --exclude /internal/drive$(if $(GO_REST_WEIGHTS), --weights $(GO_REST_WEIGHTS))$(if $(GO_REST_PACKAGES), --only-packages "$(GO_REST_PACKAGES)") $(or $(SHARD),1/1) $(GO_RACE_FLAGS) -count=1 -json -timeout=$(GO_TEST_TIMEOUT) $(GO_TEST_EXTRA)

# One balanced slice of internal/app: make ci-go-app SHARD=2/4.
ci-go-app:
	scripts/go-test-shard $(if $(GO_APP_WEIGHTS),--weights $(GO_APP_WEIGHTS)) $(GO_SLICED_PACKAGE) $(SHARD) $(GO_RACE_FLAGS) -count=1 -json -timeout=$(GO_TEST_TIMEOUT) $(GO_TEST_EXTRA)

# One balanced slice of internal/drive: make ci-go-drive SHARD=1/2.
ci-go-drive:
	scripts/go-test-shard $(if $(GO_DRIVE_WEIGHTS),--weights $(GO_DRIVE_WEIGHTS)) $(GO_DRIVE_PACKAGE) $(SHARD) $(GO_RACE_FLAGS) -count=1 -json -timeout=$(GO_TEST_TIMEOUT) $(GO_TEST_EXTRA)

# Lints scripts/go-test-shard and checks that its slices cover a package
# exactly once under both round-robin and duration-weighted assignment.
test-go-test-shard:
	scripts/go-test-shard.test.sh

# Lints scripts/e2e-shard and checks dynamic discovery, duration-weighted
# sharding, round-robin fallback, and bad-input rejection.
test-e2e-shard:
	scripts/e2e-shard.test.sh

# Regenerates scripts/ci-weights/{go-app,go-drive,go-rest,e2e}.tsv deterministically
# from recent GitHub Actions nightly Go JSON + green main/nightly Playwright JSON
# reports (or local directories via ARTIFACTS_DIR / GO_DIR / E2E_DIR).
refresh-ci-weights:
	scripts/refresh-ci-weights \
		$(if $(REPO),--repo "$(REPO)") \
		$(if $(BRANCH),--branch "$(BRANCH)") \
		$(if $(NIGHTLY_RUN_ID),--nightly-run-id "$(NIGHTLY_RUN_ID)") \
		$(if $(CI_RUN_ID),--ci-run-id "$(CI_RUN_ID)") \
		$(if $(E2E_SOURCE),--e2e-source "$(E2E_SOURCE)") \
		$(if $(ARTIFACTS_DIR),--artifacts-dir "$(ARTIFACTS_DIR)") \
		$(if $(GO_DIR),--go-dir "$(GO_DIR)") \
		$(if $(E2E_DIR),--e2e-dir "$(E2E_DIR)") \
		$(if $(OUT_DIR),--out-dir "$(OUT_DIR)") \
		$(if $(GO_COUNT),--go-count "$(GO_COUNT)") \
		$(REFRESH_CI_WEIGHTS_ARGS)

# Verifies scripts/refresh-ci-weights against fixture Go -json reports
# (including repeat-count normalization), Playwright JSON reports, and a
# mocked gh CLI.
test-refresh-ci-weights:
	scripts/refresh-ci-weights.test.sh

# Lints scripts/ci-plan and checks fail-closed CI planning, shadow vs enforce
# PR selection, dynamic shard counts, non-empty matrices, and exact job sums.
test-ci-plan:
	scripts/ci-plan.test.sh

INTEROP_PACKAGES = ./internal/providersync/ ./internal/mail/ ./internal/app/

# Builds the pinned Radicale and vdirsyncer environment from
# scripts/interop/requirements.txt (cached per lock file) and prints its bin
# directory. Needs python3 with venv, and network access the first time.
interop-setup:
	@scripts/interop/setup

# Runs the protocol interop checks against real servers and clients: Radicale
# and vdirsyncer for DAV, and Dovecot and Mailpit in Docker for mail. Kept out
# of ci-go: the PR suite downloads nothing and runs no outside programs.
test-interop:
	bin=$$(scripts/interop/setup) && \
		OUTPOST_INTEROP_BIN=$$bin go test -race -tags=interop -run '^TestInterop' -count=1 -timeout=20m $(INTEROP_PACKAGES)

# Stresses the Go tests and Chromium scenarios added or changed since BASE:
# repeated and shuffled, then once more on a busy processor. Does nothing when
# no test changed.
check-new-tests:
	scripts/check-new-tests $(BASE)

# Lighter repeat check for Go tests and Chromium scenarios added or changed
# since BASE: -count=3 and --repeat-each=2 without scripts/under-load.
check-new-tests-fast:
	scripts/check-new-tests --fast $(BASE)

# Lints scripts/check-new-tests and scripts/under-load and runs them against
# throwaway repositories.
test-check-new-tests:
	scripts/check-new-tests.test.sh

# Runs the local blast-radius pre-PR gate against BASE: vet, contract checks,
# oasdiff, affected Go packages + direct reverse-dependents, affected Chromium
# scenarios, and fast repeat tests on newly added or edited tests.
pre-pr:
	scripts/pre-pr "$(BASE)"

# Lints scripts/pre-pr and runs it against throwaway repositories.
test-pre-pr:
	scripts/pre-pr.test.sh

# Runs the local pre-tag gate before pushing a `mobile-v*` release tag:
# mobile JS checks, all iOS Swift native tests, ADR-0037 app-edge Node compat,
# and local iOS Simulator Showcase + compat-smoke Maestro flows.
pre-mobile-release:
	scripts/pre-mobile-release $(PRE_MOBILE_RELEASE_ARGS)

# Lints scripts/report-flakes and runs it against fixture logs and a mocked gh CLI.
test-report-flakes:
	scripts/report-flakes.test.sh

# Runs scripts/report-perf-drift and scripts/restore-perf-history unit and mocked-gh CLI tests, and lints scripts/run-web-perf.
test-report-perf-drift:
	@if command -v shellcheck >/dev/null 2>&1; then \
		shellcheck scripts/run-web-perf; \
	elif [ -n "$$CI" ]; then \
		echo "shellcheck is required in CI" >&2; exit 1; \
	else \
		echo "shellcheck not found; skipping scripts/run-web-perf lint (CI runs it)" >&2; \
	fi
	python3 -I scripts/report-perf-drift.test.py
	python3 -I scripts/restore-perf-history.test.py

# Runs the whole Go suite and every Chromium scenario once while every
# processor core is kept busy (scripts/under-load), with few cores for each
# Go package and CI's browser timeouts: a test that only passes on an idle
# machine fails here instead of on GitHub's small runners.
# The Chromium half runs even when the Go half fails, so one run finds both.
test-loaded: build-binary
	@status=0; \
	echo "GOMAXPROCS=4 scripts/under-load go test $(GO_RACE_FLAGS) -shuffle=on -timeout=90m ./..."; \
	GOMAXPROCS=4 scripts/under-load go test $(GO_RACE_FLAGS) -shuffle=on -timeout=90m ./... || status=1; \
	echo "CI=1 PLAYWRIGHT_WORKERS=8 scripts/under-load npm --prefix web run test:e2e"; \
	CI=1 PLAYWRIGHT_WORKERS=8 scripts/under-load npm --prefix web run test:e2e || status=1; \
	exit $$status

# Lints scripts/build-release and runs it against stand-in go and npm binaries.
test-build-release:
	scripts/build-release.test.sh

# Lints scripts/ghcr-manifest and runs it against a local mock OCI registry.
test-ghcr-manifest:
	scripts/ghcr-manifest.test.sh

# Lints Dockerfile.updates and .github/workflows/updates-release.yml and exercises
# updates release tag validation, GHCR promotion, and gated ops dispatch contracts.
test-updates-release:
	scripts/updates-release.test.sh

# Lints scripts/plan-vps-edge and exercises its ancestry planner, path filter, and ci.yml contracts.
test-plan-vps-edge:
	scripts/plan-vps-edge.test.sh

# Lints scripts/check-vulns and runs it against stand-in go and npm binaries.
test-check-vulns:
	scripts/check-vulns.test.sh

# Lints scripts/check-api-break and runs it against throwaway git repositories.
test-check-api-break:
	scripts/check-api-break.test.sh

# Runs scripts/test-release-upgrade.py's unit and stand-in drill tests.
test-release-upgrade:
	python3 -I scripts/test-release-upgrade.test.py

# Lints scripts/test-mobile-compat.sh and exercises ADR-0037 two-edge compat & workflow guards.
test-mobile-compat:
	scripts/test-mobile-compat.test.sh

# Lints .github/workflows/mobile-dogfood.yml and .github/workflows/mobile-release.yml
# and exercises mobile CD workflow gates, candidate selection, and release alignment contracts.
test-mobile-cd-workflows:
	scripts/mobile-cd-workflows.test.sh

# Lints scripts/run-mobile-e2e.sh and verifies local HTTPS cert generation, Showcase seeding, and Maestro runner wiring.
test-run-mobile-e2e:
	scripts/run-mobile-e2e.test.sh

# Validates testdata/drive-offline-contract/schema.json and vectors/*.json against
# JSON Schema Draft 2020-12, committed api/openapi.json, and real Go RFC 9457 error mappers.
check-drive-offline-contract:
	go test -count=1 -run '^TestDriveOfflineContract' ./internal/httpapi

# Verifies Drive packaging tool versions and SHA-256 checksums stay synchronized between drive/ci/Dockerfile and workflows.
check-drive-packaging-pins:
	scripts/check-drive-packaging-pins

# Lints and exercises Drive packaging pin parity, Docker fallback guards, and glibc ceiling checks.
test-drive-packaging-pins:
	scripts/check-drive-packaging-pins.test.sh

# Lints Outpost Drive two-edge compat scripts and runs unit tests + workflow guards (.github/workflows/drive-compat.yml).
test-drive-compat:
	drive/ci/11-compat.sh

# Enforces deterministic repo contract checks (wired script tests, script routing
# parity, mobile native module CI test lists, Go test hygiene, and shell pipefail guards).
check-repo-contracts:
	scripts/check-repo-contracts

test-repo-contracts:
	scripts/check-repo-contracts.test.sh

.PHONY: check-deploy test-check-deploy test-check-binary check-packaging

# Validates deploy/docker-compose.yml and the systemd units, skipping a
# validator this machine lacks (the release workflow passes --strict).
check-deploy:
	scripts/check-deploy

# Lints scripts/check-deploy and runs it against stand-in validators, then
# against deploy/ with whichever real validators are installed.
test-check-deploy:
	scripts/check-deploy.test.sh

# Lints scripts/check-binary, scripts/test-docker.sh, and
# scripts/test-docker-prebuilt.sh, and runs their stand-in contract tests.
test-check-binary:
	scripts/check-binary.test.sh
	scripts/test-docker-prebuilt.test.sh

# Local packaging verification for this machine's target: builds and checks
# the static binary (`outpost doctor`), validates deploy files, and runs the
# Docker smoke across both Compose files for both the source image and the
# prebuilt target (`--skip-web-build` reuses the fresh web/build just created
# by scripts/build-release). Needs Docker Compose, curl and jq.
check-packaging:
	@out=$$(mktemp -d); trap 'rm -rf -- "$$out"' EXIT; \
		target=$$(go env GOOS)/$$(go env GOARCH); \
		docker_platform=linux/$$(go env GOARCH); \
		scripts/build-release --tag v0.0.0-dev.local --out "$$out" --targets "$$target" --skip-notices --skip-checksums && \
		scripts/check-binary --target "$$target" --version 0.0.0-dev.local "$$out/outpost-v0.0.0-dev.local-$${target%/*}-$${target#*/}.tar.gz" && \
		scripts/check-deploy && \
		bash scripts/test-docker.sh --compose dev && \
		bash scripts/test-docker.sh --compose reference && \
		bash scripts/test-docker-prebuilt.sh --platform "$$docker_platform" --compose both --skip-web-build

# Formats Go (excluding generated sqlcgen and byte-exact testdata) and JS/TS/CSS
# across web, all six shared packages, Outpost Drive tray UI/tests, and mobile
# using root .oxfmtrc.json exclusions (keeping zero node_modules in drive/tray).
fmt:
	git ls-files -z --cached --others --exclude-standard '*.go' ':!internal/db/sqlcgen/**' ':!testdata/**' ':!**/testdata/**' | xargs -0 gofmt -s -w
	npm --prefix web exec -- oxfmt --write web packages drive/tray
	npm --prefix mobile exec -- oxfmt --write mobile

# Runs all static lint checks across Go, web/shared/tray, mobile (Oxfmt, Oxlint,
# and ESLint), tracked shell scripts, and GitHub Actions workflows.
lint: ci-go-vet ci-contract-web-lint lint-scripts lint-workflows
	npm --prefix mobile exec -- oxfmt --check mobile
	npm --prefix mobile exec -- oxlint --type-aware --deny-warnings mobile
	npm --prefix mobile run lint

# Dynamically discovers every tracked .sh file and every tracked extensionless
# sh/bash-shebang script across the repo and lints them with shellcheck -x.
# Fails hard when CI is set; warns and skips locally only when shellcheck is absent.
lint-scripts:
	scripts/lint-scripts

# Lints scripts/lint-scripts and exercises repo-wide script discovery,
# workflow linting, and shellcheck/actionlint external-binary conventions.
test-lint-scripts:
	scripts/lint-scripts.test.sh

# Exercises Go GOCACHE working-set pruning (prepare + prune) against real go vet.
test-gocache-trim:
	scripts/gocache-trim.test.sh

# Exercises main-only superseded cache retention, retired prefix cleanup, and
# closed-PR cache pruning in scripts/prune-ci-caches.
test-prune-ci-caches:
	scripts/prune-ci-caches.test.sh

# Lints every GitHub Actions workflow under .github/workflows/.
# Fails hard when CI is set; warns and skips locally only when actionlint is absent.
lint-workflows:
	@if command -v actionlint >/dev/null 2>&1; then \
		actionlint; \
	elif [ -n "$$CI" ]; then \
		echo "actionlint is required in CI" >&2; exit 1; \
	else \
		echo "actionlint not found; skipping workflow lint (CI runs it; install with 'brew install actionlint')" >&2; \
	fi

# Lints the interop scripts. CI requires shellcheck.
check-interop-scripts:
	@if command -v shellcheck >/dev/null 2>&1; then \
		shellcheck -x scripts/interop/setup scripts/interop/lock; \
	elif [ -n "$$CI" ]; then \
		echo "shellcheck is required in CI" >&2; exit 1; \
	else \
		echo "shellcheck not found; skipping lint (CI runs it)" >&2; \
	fi

ci-contract: ci-contract-checks
	npm --prefix web run test:e2e

# The contract check's halves, run side by side: script tests, web checks,
# artifact-backed checks, and the Chromium scenarios (ci-e2e). Cap script-test
# parallelism to the host's CPU count (at most 8) so 4-vCPU CI runners are not
# oversubscribed.
CONTRACT_JOBS = $(shell (nproc 2>/dev/null || getconf _NPROCESSORS_ONLN 2>/dev/null) | awk '{n=int($$1); if (n<1) n=4; if (n>8) n=8; print n} END {if (NR==0) print 4}')
ci-contract-scripts:
	$(MAKE) -j$(CONTRACT_JOBS) lint-scripts lint-workflows test-lint-scripts test-ci-go-vet check-interop-scripts check-node-version test-check-node-version \
		check-js-tool-versions test-check-js-tool-versions \
		check-root-hygiene test-check-root-hygiene \
		test-go-test-shard test-e2e-shard test-refresh-ci-weights test-ci-plan test-gocache-trim test-prune-ci-caches test-build-release test-ghcr-manifest \
		test-updates-release test-plan-vps-edge test-check-vulns test-check-api-break test-release-upgrade \
		test-check-deploy test-check-binary test-check-new-tests test-pre-pr test-report-flakes \
		test-report-perf-drift test-mobile-compat test-mobile-cd-workflows test-run-mobile-e2e \
		test-drive-packaging-pins test-drive-compat check-drive-offline-contract test-repo-contracts

ci-contract-web-typecheck:
	npm --prefix web run check:api
	npm --prefix web run typecheck

ci-contract-web-lint:
	npm --prefix web exec -- oxfmt --check web packages drive/tray
	npm --prefix web exec -- oxlint --type-aware --deny-warnings web packages drive/tray

ci-contract-web-test:
	npm --prefix web test

# Runs OpenAPI client check, web TypeScript typecheck, Oxlint (web, shared
# packages, and Outpost Drive tray), and Vitest sequentially so tsc --noEmit,
# oxlint, and Vitest workers do not oversubscribe 4-vCPU CI runners.
ci-contract-web: ci-contract-web-typecheck ci-contract-web-lint ci-contract-web-test

# Checks that consume the built binaries and web/build bundle (reuses prebuilt
# artifacts when OUTPOST_PREBUILT=1; builds from source locally).
ci-contract-artifacts:
ifneq ($(OUTPOST_PREBUILT_ENABLED),)
	$(MAKE) verify-prebuilt-binaries verify-prebuilt-web
else
	$(MAKE) build-binary
endif
	$(MAKE) check-openapi-spec
	$(MAKE) check-config-docs
	$(MAKE) check-bundle
	$(MAKE) -j2 check-licenses check-notices

ci-contract-checks: ci-contract-scripts ci-contract-web ci-contract-artifacts

# Verifies .node-version stays in sync with Dockerfile, package.json engines, and CI workflows.
check-node-version:
	scripts/check-node-version

# Lints scripts/check-node-version and runs it against throwaway fixture repositories.
test-check-node-version:
	scripts/check-node-version.test.sh

# Verifies web and mobile pin identical exact devDependency versions for TypeScript and Oxc tooling.
check-js-tool-versions:
	scripts/check-js-tool-versions

# Lints scripts/check-js-tool-versions and runs it against throwaway fixture repositories.
test-check-js-tool-versions:
	scripts/check-js-tool-versions.test.sh

# Verifies CLAUDE.md -> AGENTS.md symlink, advisory .coderabbit.yaml four-tool policy, and .git-blame-ignore-revs SHAs.
check-root-hygiene:
	scripts/check-root-hygiene

# Lints scripts/check-root-hygiene and runs it against throwaway fixture repositories and the real repo.
test-check-root-hygiene:
	scripts/check-root-hygiene.test.sh

# Mobile static checks: Node pin sync, design-token drift & unit tests,
# licenses, identity manifest, TypeScript, Oxfmt, Oxlint, and ESLint.
ci-mobile-static: check-node-version test-check-node-version
	scripts/check-repo-contracts --only mobile-modules
	npm --prefix mobile run tokens:check
	npm --prefix mobile run tokens:test
	npm --prefix mobile run check:licenses
	npm --prefix mobile run check:manifest
	npm --prefix mobile run typecheck
	npm --prefix mobile exec -- oxfmt --check mobile
	npm --prefix mobile exec -- oxlint --type-aware --deny-warnings mobile
	npm --prefix mobile run lint

# Mobile Jest unit tests. With SHARD=1/2, runs one Jest shard; without SHARD,
# runs the full suite.
ci-mobile-unit:
	npm --prefix mobile test $(if $(SHARD),-- --shard=$(SHARD))

# Mobile Linux CI checks: static checks and Jest unit suite (used locally by
# make pre-pr, scripts/pre-mobile-release, and release/nightly workflows).
ci-mobile-checks: ci-mobile-static ci-mobile-unit

# Outpost Drive CI checks: runs every executable drive/ci/*.sh script (excluding
# linux-test-env.sh). On Linux (and CI) runs directly on the host; on non-Linux
# hosts (macOS) delegates to the reproducible Linux container harness.
ci-drive-checks:
	@if [ "$$(uname -s)" = "Linux" ]; then \
		found=0; \
		for script in drive/ci/*.sh; do \
			[ -f "$$script" ] || continue; \
			base=$$(basename "$$script"); \
			[ "$$base" = "linux-test-env.sh" ] && continue; \
			[ -x "$$script" ] || continue; \
			found=1; \
			echo "==> Running $$script"; \
			"$$script" || exit $$?; \
		done; \
		if [ "$$found" -eq 0 ]; then \
			echo "ci-drive-checks: no executable check scripts found under drive/ci/" >&2; \
			exit 1; \
		fi; \
	else \
		drive/ci/linux-test-env.sh --ci; \
	fi

# Outpost Drive macOS CI checks: runs every executable drive/macos/ci/*.sh script.
ci-drive-macos-checks:
	@if [ "$$(uname -s)" != "Darwin" ]; then \
		echo "ci-drive-macos-checks: macOS host required" >&2; \
		exit 1; \
	fi
	@found=0; \
	for script in drive/macos/ci/*.sh; do \
		[ -f "$$script" ] || continue; \
		[ -x "$$script" ] || continue; \
		found=1; \
		echo "==> Running $$script"; \
		"$$script" || exit $$?; \
	done; \
	if [ "$$found" -eq 0 ]; then \
		echo "ci-drive-macos-checks: no executable check scripts found under drive/macos/ci/" >&2; \
		exit 1; \
	fi

# Generates drive/macos/OutpostDrive.xcodeproj via the pinned XcodeGen binary.
drive-macos-generate:
	drive/macos/scripts/generate-project.sh

# Runs unsigned macOS CI builds/tests (swift test + xcodebuild CODE_SIGNING_ALLOWED=NO).
drive-macos-test-unsigned:
	drive/macos/ci/01-macos-build-and-test.sh

# Builds a local Apple Development signed Outpost Drive.app bundle.
# Example: make drive-macos-build-signed [TEAM_ID=89YC3TME7T] [TESTING_MODE=1]
drive-macos-build-signed:
	drive/macos/scripts/build-signed.sh \
		$(if $(TEAM_ID),--team-id "$(TEAM_ID)") \
		$(if $(BUNDLE_ID),--bundle-id "$(BUNDLE_ID)") \
		$(if $(CONFIGURATION),--configuration "$(CONFIGURATION)") \
		$(if $(filter 1 true yes,$(TESTING_MODE)),--testing-mode)

# One duration-balanced slice of the Chromium scenarios: make ci-e2e SHARD=2/10.
# With no SHARD it runs them all. Set E2E_SPECS=<csv> to restrict sharding to a
# planned subset of specs.
ci-e2e: $(if $(OUTPOST_PREBUILT_ENABLED),verify-prebuilt-binaries,build-binary)
ifneq ($(SHARD),)
	scripts/e2e-shard$(if $(E2E_SHARD_WEIGHTS), --weights $(E2E_SHARD_WEIGHTS))$(if $(E2E_SPECS), --only-specs "$(E2E_SPECS)") $(SHARD)$(if $(E2E_EXTRA), -- $(E2E_EXTRA))
else
	npm --prefix web run test:e2e$(if $(E2E_EXTRA), -- $(E2E_EXTRA))
endif

preflight: ci-go ci-contract
