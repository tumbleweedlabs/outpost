OPENAPI := api/openapi.json
BASE ?= origin/master
GO_LICENSES := Apache-2.0,BSD-2-Clause,BSD-3-Clause,ISC,MIT,MPL-2.0

.PHONY: generate-openapi check-openapi oasdiff

generate-openapi:
	@tmp=$$(mktemp "$(OPENAPI).XXXXXX"); trap 'rm -f "$$tmp"' EXIT; \
		go run ./cmd/outpost openapi dump > "$$tmp" && mv "$$tmp" "$(OPENAPI)"
	npm --prefix web run generate:api

check-openapi:
	@tmp=$$(mktemp); trap 'rm -f "$$tmp"' EXIT; \
		go run ./cmd/outpost openapi dump > "$$tmp" && diff -u "$(OPENAPI)" "$$tmp"
	npm --prefix web run check:api
	npm --prefix web run typecheck

oasdiff:
	@git cat-file -e "$(BASE)^{commit}" || exit 1; \
		if ! git cat-file -e "$(BASE):$(OPENAPI)" 2>/dev/null; then \
			echo "No OpenAPI contract at $(BASE) to compare"; exit 0; \
		fi; \
		go run github.com/oasdiff/oasdiff@v1.41.0 breaking --allow-external-refs=false "$(BASE):$(OPENAPI)" "$(OPENAPI)"

.PHONY: build build-binary test-smoke check-licenses

build:
	npm --prefix web ci
	$(MAKE) build-binary

build-binary:
	npm --prefix web run build
	CGO_ENABLED=0 go build -tags webui -o outpost ./cmd/outpost

test-smoke: build-binary
	npm --prefix web run test:e2e

# Run after build-binary so Go can load the production embed.FS package.
check-licenses:
	CGO_ENABLED=0 GOFLAGS=-tags=webui go run github.com/google/go-licenses/v2@v2.0.1 check --allowed_licenses=$(GO_LICENSES) ./cmd/outpost
	npm --prefix web run check:licenses

.PHONY: preflight-setup ci-go ci-contract test-interop interop-setup check-land-group check-renumber-migrations check-ci-runner check-new-tests test-check-new-tests preflight

# Set PLAYWRIGHT_INSTALL_FLAGS=--with-deps on Linux hosts that need Chromium system libraries.
preflight-setup:
	npm --prefix web ci
	npm --prefix web exec -- playwright install $(PLAYWRIGHT_INSTALL_FLAGS) --only-shell chromium

# Vet first so malformed struct tags and similar mistakes fail CI.
# Stream test events and give Go time to print timeout stacks before CI cancels the job.
# internal/app takes about 11 minutes, over 15 under heavy load; 30m leaves room.
# The interop vet only type-checks the real-server tests, so a renamed helper
# breaks this pass instead of the nightly run.
ci-go:
	go vet ./...
	go vet -tags=interop $(INTEROP_PACKAGES)
	go test -race -json -timeout=30m ./...

INTEROP_PACKAGES = ./internal/providersync/ ./internal/app/

# Builds the pinned Radicale and vdirsyncer environment from
# scripts/interop/requirements.txt (cached per lock file) and prints its bin
# directory. Needs python3 with venv, and network access the first time.
interop-setup:
	@scripts/interop/setup

# Runs the DAV interop checks against real Radicale and vdirsyncer
# (README, "DAV interop"). Kept out of ci-go: the PR suite downloads nothing
# and runs no outside programs.
test-interop:
	bin=$$(scripts/interop/setup) && \
		OUTPOST_INTEROP_BIN=$$bin go test -race -tags=interop -run '^TestInterop' -count=1 -timeout=20m $(INTEROP_PACKAGES)

# Lints scripts/land-group and runs it against a throwaway repository.
check-land-group:
	scripts/land-group.test.sh

# Lints scripts/renumber-migrations and runs it against throwaway repositories.
check-renumber-migrations:
	scripts/renumber-migrations.test.sh

# Stresses the Go tests and Chromium scenarios added or changed since BASE
# before handoff (AGENTS.md, Testing). Does nothing when no test changed.
check-new-tests:
	scripts/check-new-tests $(BASE)

# Lints scripts/check-new-tests and runs it against throwaway repositories.
test-check-new-tests:
	scripts/check-new-tests.test.sh

# Lints the self-hosted runner installer and the interop scripts. CI requires
# shellcheck.
check-ci-runner:
	@if command -v shellcheck >/dev/null 2>&1; then \
		shellcheck -x scripts/ci-runner/*.sh scripts/interop/setup scripts/interop/lock; \
	elif [ -n "$$CI" ]; then \
		echo "shellcheck is required in CI" >&2; exit 1; \
	else \
		echo "shellcheck not found; skipping lint (CI runs it)" >&2; \
	fi

ci-contract:
	$(MAKE) check-land-group
	$(MAKE) check-renumber-migrations
	$(MAKE) check-ci-runner
	$(MAKE) check-openapi
	npm --prefix web test
	$(MAKE) build-binary
	$(MAKE) check-licenses
	npm --prefix web run test:e2e

preflight: ci-go ci-contract test-check-new-tests
