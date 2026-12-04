# The Linux machine scripts/ci-local runs the go and contract checks in. It
# carries what GitHub's ubuntu-latest runner gave those jobs: Go, Node,
# Chromium with its system libraries, and the command-line tools the script
# self-tests call. scripts/ci-local builds it, tagged with a hash of this file
# and the Go and Playwright versions the repo asks for, so it is rebuilt only
# when one changes. NODE_MAJOR is the Node line ci.yml sets up; the image
# takes that line's newest release when it is built, as setup-node does.
FROM ubuntu:24.04

ARG GO_VERSION
ARG NODE_MAJOR=26
ARG PLAYWRIGHT_VERSION
ARG SHELLCHECK_VERSION=0.11.0

ENV DEBIAN_FRONTEND=noninteractive \
    PATH=/usr/local/go/bin:/usr/local/node/bin:/home/ci/go/bin:$PATH \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright \
    CI=1

RUN apt-get update && apt-get install -y --no-install-recommends \
        ca-certificates curl git make gcc libc6-dev jq libatomic1 sqlite3 file python3 \
        xz-utils tar gzip zstd unzip openssh-client procps psmisc \
    && rm -rf /var/lib/apt/lists/*

RUN set -eu; arch="$(dpkg --print-architecture)"; \
    curl -fsSL "https://go.dev/dl/go${GO_VERSION}.linux-${arch}.tar.gz" | tar -xz -C /usr/local; \
    node_arch="$arch"; [ "$arch" = amd64 ] && node_arch=x64; \
    node_file="$(curl -fsSL "https://nodejs.org/dist/latest-v${NODE_MAJOR}.x/SHASUMS256.txt" \
        | awk -v a="linux-${node_arch}.tar.xz" '$2 ~ a"$" {print $2; exit}')"; \
    [ -n "$node_file" ]; \
    mkdir -p /usr/local/node; \
    curl -fsSL "https://nodejs.org/dist/latest-v${NODE_MAJOR}.x/${node_file}" \
        | tar -xJ -C /usr/local/node --strip-components=1; \
    sc_arch="$(uname -m)"; \
    curl -fsSL "https://github.com/koalaman/shellcheck/releases/download/v${SHELLCHECK_VERSION}/shellcheck-v${SHELLCHECK_VERSION}.linux.${sc_arch}.tar.xz" \
        | tar -xJ -C /usr/local/bin --strip-components=1 "shellcheck-v${SHELLCHECK_VERSION}/shellcheck"; \
    go version; node --version; shellcheck --version

# Chromium and the system libraries it needs, the same browser build the
# repo's Playwright version asks for.
RUN npx -y "playwright@${PLAYWRIGHT_VERSION}" install --with-deps --only-shell chromium \
    && rm -rf /var/lib/apt/lists/* /root/.npm

RUN git config --system user.name ci-local \
    && git config --system user.email ci-local@localhost \
    && git config --system init.defaultBranch master \
    && git config --system --add safe.directory '*'

# The jobs run as an ordinary user, as on GitHub's runners: as root, the
# tests that check unreadable or read-only files skip themselves. The cache
# folders exist here so the named volumes mounted on them start out owned
# by this user.
RUN userdel -r ubuntu 2>/dev/null || true; \
    useradd --create-home --uid 1000 ci \
    && mkdir -p /home/ci/.cache/go-build /home/ci/go/pkg/mod /home/ci/.npm /logs \
    && chown -R ci:ci /home/ci /logs /ms-playwright
USER ci
WORKDIR /home/ci
