FROM --platform=$BUILDPLATFORM node:26-trixie-slim AS web-build
WORKDIR /src/web
COPY web/package.json web/package-lock.json ./
RUN npm ci
COPY web/index.html web/tsconfig.json web/vite.config.ts ./
COPY web/src/ ./src/
RUN npm run build

FROM --platform=$BUILDPLATFORM golang:1.27.3-trixie AS go-build
WORKDIR /src
COPY go.mod go.sum ./
RUN go mod download \
    && go install github.com/google/go-licenses/v2@v2.0.1
COPY cmd/ ./cmd/
COPY internal/ ./internal/
COPY web/*.go ./web/
COPY --from=web-build /src/web/build/ ./web/build/
ARG TARGETOS
ARG TARGETARCH
RUN export CGO_ENABLED=0 GOOS="$TARGETOS" GOARCH="$TARGETARCH" GOFLAGS=-tags=webui \
    && go build -trimpath -o /outpost ./cmd/outpost \
    && go-licenses save --ignore github.com/tumbleweedlabs/outpost \
        --save_path /go-notices ./cmd/outpost \
    && go-licenses report --ignore github.com/tumbleweedlabs/outpost \
        ./cmd/outpost > /go-notices/dependencies.csv

FROM debian:trixie-slim
LABEL org.opencontainers.image.source="https://github.com/tumbleweedlabs/outpost" \
      org.opencontainers.image.licenses="Apache-2.0"
RUN apt-get update \
    && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
        ca-certificates ffmpeg libheif-plugin-libde265 libvips-tools poppler-utils \
    && rm -rf /var/lib/apt/lists/* \
    && groupadd --gid 10001 outpost \
    && useradd --uid 10001 --gid 10001 --create-home outpost \
    && install -d -m 0700 -o outpost -g outpost /var/lib/outpost

COPY LICENSE NOTICE /usr/share/doc/outpost/
# The Debian base supplies prlimit through its Essential util-linux package.
# Record the exact Debian source versions for the CLI tools and their dependencies.
RUN test -x /usr/bin/prlimit \
    && dpkg-query -W -f='${source:Package}\t${source:Version}\n' > /tmp/outpost-sources \
    && sort -u /tmp/outpost-sources > /tmp/outpost-sources-sorted \
    && awk '{ gsub(/:/, "%3A", $2); gsub(/[+]/, "%2B", $2); \
              print "https://snapshot.debian.org/package/" $1 "/" $2 "/" }' \
        /tmp/outpost-sources-sorted > /usr/share/doc/outpost/debian-sources.txt \
    && rm /tmp/outpost-sources /tmp/outpost-sources-sorted
COPY --from=go-build /outpost /usr/local/bin/outpost
COPY --from=go-build /go-notices/ /usr/share/doc/outpost/go-notices/
COPY --from=go-build /usr/local/go/LICENSE /usr/local/go/PATENTS /usr/share/doc/outpost/go-toolchain/

ENV HOME=/home/outpost OUTPOST_DATA_DIR=/var/lib/outpost
EXPOSE 8080
USER 10001:10001
ENTRYPOINT ["outpost"]
CMD ["serve"]
