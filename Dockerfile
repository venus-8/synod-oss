# syntax=docker/dockerfile:1.7
# The gate alone, against an external NATS (HUB_NATS_URL, HUB_NATS_USER,
# HUB_NATS_PASS). No nats-server inside. One static musl binary on Alpine.
# The build stages stand on denisitpro/blood-builder, which holds Blood, clang/lld,
# the musl sysroot and a static libnats (without TLS: the gate speaks plain NATS)
# for both CPUs.
#   gate       cross build of gate/, on the build machine's own CPU
#   final      the binary, non-root; no RUN, so no emulation for another CPU
# `--target hub --output type=local,dest=out` builds the static Linux client
# from client/ and the files that are installed beside it.
#
#   docker build -t synod .
#
# The Blood of the base image must be the one version.txt names (the macOS client
# is built with that one): a build stage fails when they differ.

FROM --platform=$BUILDPLATFORM denisitpro/blood-builder:0.0.25-r1 AS gate

COPY version.txt /tmp/version.txt
RUN want="$(tr -d '[:space:]' < /tmp/version.txt)" && have="$(blood --version | cut -d' ' -f2)" \
 && { [ "$want" = "$have" ] || { echo "synod: version.txt names Blood '$want', the base image has Blood '$have': change version.txt or the FROM tag" >&2; exit 1; }; }

ARG TARGETARCH
WORKDIR /src/gate
COPY gate ./
# Blood takes FFI paths inside the package only, so nats.c is copied into vendor/.
# Its license leaves this stage under a path that does not name the CPU.
RUN . "/opt/cross/$TARGETARCH.env" \
 && mkdir -p vendor /out \
 && cp -r "$NATS_DIR/include" "$NATS_DIR/lib" vendor/ \
 && cp "$NATS_DIR/LICENSE" /out/nats.c.LICENSE \
 && cp package.lock /tmp/lock \
 && blood pkg fetch \
 && cmp package.lock /tmp/lock

# The release this image is built from: the release build passes the git tag. Without it
# version.blood stays as checked in and the gate says `dev`.
ARG SYNOD_VERSION=
RUN case "$SYNOD_VERSION" in *[!A-Za-z0-9._+-]*) echo "synod: SYNOD_VERSION '$SYNOD_VERSION' is not a release tag" >&2; exit 1 ;; esac \
 && if [ -n "$SYNOD_VERSION" ]; then printf 'namespace synod_gate\n\npub const VERSION: str = "%s"\n' "$SYNOD_VERSION" > version.blood; fi \
 && . "/opt/cross/$TARGETARCH.env" \
 && blood build --release --target "$BLOOD_TARGET" -o /out/synod-gate

# ---------------------------------------------------------------------------

FROM --platform=$BUILDPLATFORM denisitpro/blood-builder:0.0.25-r1 AS hub-build

COPY version.txt /tmp/version.txt
RUN want="$(tr -d '[:space:]' < /tmp/version.txt)" && have="$(blood --version | cut -d' ' -f2)" \
 && { [ "$want" = "$have" ] || { echo "synod: version.txt names Blood '$want', the base image has Blood '$have': change version.txt or the FROM tag" >&2; exit 1; }; }

ARG TARGETARCH
WORKDIR /src/client
COPY client ./
# `hub --version` names the release, as the gate does; without it version.blood stays as checked in.
ARG SYNOD_VERSION=
RUN case "$SYNOD_VERSION" in *[!A-Za-z0-9._+-]*) echo "synod: SYNOD_VERSION '$SYNOD_VERSION' is not a release tag" >&2; exit 1 ;; esac \
 && if [ -n "$SYNOD_VERSION" ]; then printf 'namespace hub\n\npub const VERSION: str = "%s"\n' "$SYNOD_VERSION" > version.blood; fi \
 && . "/opt/cross/$TARGETARCH.env" \
 && cp package.lock /tmp/lock \
 && blood pkg fetch \
 && cmp package.lock /tmp/lock \
 && blood build hub.main --release --target "$BLOOD_TARGET" -o /out/hub

# the archives carry the harness files too, for hand-made setups; `hub install` needs the program alone
FROM scratch AS hub

COPY --from=hub-build /out/hub /hub
COPY client/claude.settings.json /claude.settings.json
COPY plugin/opencode.js /opencode.js
COPY LICENSE /LICENSE

# ---------------------------------------------------------------------------

FROM alpine:3.25 AS final

WORKDIR /app

# HUB_TOKEN, the secret every client sends, comes from the run.
ENV HUB_PORT=8790

COPY --from=gate /out/synod-gate /usr/local/bin/synod-gate
# synod's own license, and that of nats.c (Apache-2.0), which is linked into the binary
COPY LICENSE /usr/share/licenses/synod/LICENSE
COPY --from=gate /out/nats.c.LICENSE /usr/share/licenses/nats.c/LICENSE

USER 1000:1000

# the gate listens on 127.0.0.1 only: run the container with host networking
EXPOSE 8790

# unhealthy while the gate cannot reach NATS (/healthz answers 503)
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD wget -q -O /dev/null "http://127.0.0.1:${HUB_PORT}/healthz" || exit 1

CMD ["synod-gate"]
