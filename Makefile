OPENAPI := api/openapi.json
BASE ?= origin/master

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

.PHONY: build

build:
	npm --prefix web ci
	npm --prefix web run build
	CGO_ENABLED=0 go build -tags webui -o outpost ./cmd/outpost
