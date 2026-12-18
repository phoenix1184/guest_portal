# Guest Portal - guest-facing service
#
# Stages:
#   dependencies / builder   TypeScript build (node 24)
#   admin_test_artifacts     test-only, needs the named build context "admin_source"
#   test                     full developer test suite (docker build --target test ...)
#   bundle                   esbuild bundle of the production entry points + npm audit
#   runtime_root             Alpine + node binary + bundle, then hardened (no shell, no apk)
#   runtime  (default)       runtime_root flattened into one layer, no node_modules, no npm
#
# Only the runtime stage is built by default. Developer tests are not part of the image build;
# the runtime stage runs a few environment checks only.

ARG NODE_IMAGE=node:24.24.0-alpine3.24@sha256:0a86784c21bbebb1d901d01fcfb06659da580c0d7e81a712d93e4fa2fb3a89f0
ARG ALPINE_IMAGE=alpine:3.24@sha256:f59abe656b692d901e184be3445e084786602108599d2a51d229c0f5a48c71bf

FROM ${NODE_IMAGE} AS dependencies

WORKDIR /app

COPY package.json package-lock.json tsconfig.json ./

RUN npm ci --ignore-scripts

FROM dependencies AS builder

WORKDIR /app

COPY prod/src ./prod/src
COPY public/index.html public/app.js ./public/
COPY prod/src/portal.css ./public/portal.css

RUN npm run build

# Test-only compiler stage. admin_source is the explicit local named context
# supplied by inte/test.sh and inte/test-db.sh, never a service image.
FROM ${NODE_IMAGE} AS admin_test_artifacts
WORKDIR /admin-source
COPY --from=admin_source /package.json /package-lock.json ./
RUN npm ci --ignore-scripts --include=dev
COPY --from=admin_source /tsconfig.json ./
COPY --from=admin_source /prod/src ./prod/src
RUN node node_modules/typescript/bin/tsc -p tsconfig.json

FROM builder AS test

WORKDIR /app

COPY inte/src ./inte/src

COPY --from=admin_test_artifacts /admin-source/dist/admin-prod-src-router-import-store.js ./admin-test-artifacts/admin-prod-src-router-import-store.js
COPY --from=admin_test_artifacts /admin-source/dist/admin-prod-src-router-maintenance-store.js ./admin-test-artifacts/admin-prod-src-router-maintenance-store.js
COPY --from=admin_test_artifacts /admin-source/dist/admin-prod-src-router-batch-state.js ./admin-test-artifacts/admin-prod-src-router-batch-state.js
COPY --from=admin_test_artifacts /admin-source/dist/admin-prod-src-router-maintenance-plan.js ./admin-test-artifacts/admin-prod-src-router-maintenance-plan.js
COPY --from=admin_test_artifacts /admin-source/dist/admin-prod-src-router-maintenance-state.js ./admin-test-artifacts/admin-prod-src-router-maintenance-state.js
COPY --from=admin_test_artifacts /admin-source/dist/admin-prod-src-router-reconciliation.js ./admin-test-artifacts/admin-prod-src-router-reconciliation.js

COPY --from=admin_test_artifacts /admin-source/dist/admin-prod-src-router-cleanup-batch-store.js ./admin-test-artifacts/admin-prod-src-router-cleanup-batch-store.js
COPY --from=admin_test_artifacts /admin-source/dist/admin-prod-src-router-cleanup-batch-plan.js ./admin-test-artifacts/admin-prod-src-router-cleanup-batch-plan.js
COPY --from=admin_test_artifacts /admin-source/dist/admin-prod-src-router-reference-inventory.js ./admin-test-artifacts/admin-prod-src-router-reference-inventory.js
RUN npm run build && npm run typecheck

CMD ["npm", "test"]

# Production bundle: the server only (the expiry cleanup runs as a worker inside it), same path
# as the tsc output so relative paths (../../../public) keep working.
FROM builder AS bundle

WORKDIR /app

RUN npm audit --omit=dev --audit-level=low

RUN V=$(node -p "require('./package.json').version") && node node_modules/esbuild/bin/esbuild \
      dist/prod/src/prod-src-server.js \
      "--define:__APP_VERSION__=\"$V\"" \
      --bundle --platform=node --target=node24 --format=esm \
      --outbase=dist --outdir=bundle/dist \
      --minify --keep-names \
      --external:pg-native \
      --legal-comments=eof --log-level=warning \
      "--banner:js=import { createRequire as __guestPortalCreateRequire } from 'node:module'; const require = __guestPortalCreateRequire(import.meta.url);"

# Developer tool, never part of the runtime image: the pre-live reset is built on demand by
# prelive-reset.sh (docker build --target tools --output type=local,dest=...) and mounted
# read-only into a one-off container.
FROM builder AS tools-bundle
RUN node node_modules/esbuild/bin/esbuild \
      dist/prod/src/scripts/prod-src-scripts-prelive-reset.js \
      --bundle --platform=node --target=node24 --format=esm \
      --outfile=tools/prelive-reset.js \
      --external:pg-native \
      --legal-comments=eof --log-level=warning \
      "--banner:js=import { createRequire as __guestPortalCreateRequire } from 'node:module'; const require = __guestPortalCreateRequire(import.meta.url);"
FROM scratch AS tools
COPY --from=tools-bundle /app/tools/ /

FROM ${NODE_IMAGE} AS node_binary
# Debug symbols are not needed at runtime (~18 MB smaller binary).
RUN apk add --no-cache binutils && strip /usr/local/bin/node

FROM ${ALPINE_IMAGE} AS runtime_root

RUN apk upgrade --no-cache \
 && apk add --no-cache libstdc++ libgcc \
 && addgroup -g 1000 node \
 && adduser -u 1000 -G node -s /sbin/nologin -D -H node

COPY --from=node_binary /usr/local/bin/node /usr/local/bin/node

WORKDIR /app

ENV NODE_ENV=production

# The bundle is ESM; a minimal package.json marks .js files as modules.
RUN printf '{"name":"guest-portal","private":true,"type":"module"}\n' > package.json

COPY --from=bundle /app/bundle/dist ./dist
COPY --from=builder /app/public/index.html /app/public/app.js /app/public/portal.css ./public/
RUN chmod 0755 public && chmod 0644 public/*

# Environment checks: runtime works, entry points parse, only the expected public assets,
# no tests, no private branding, no dependencies outside the bundle.
RUN node --version \
 && test -f dist/prod/src/prod-src-server.js && node --check dist/prod/src/prod-src-server.js \
 && test ! -e dist/prod/src/scripts \
 && test -f public/index.html && test -f public/app.js && test -f public/portal.css \
 && test "$(find public -mindepth 1 -maxdepth 1 | wc -l)" -eq 3 \
 && test ! -e public/styles.css \
 && test ! -e node_modules && test ! -e inte && test ! -e dist/inte && test ! -e admin-test-artifacts \
 && test -z "$(find dist -type f \( -name '*.test.*' -o -name '*.orig' -o -name '*.rej' \) -print -quit)" \
 && test ! -e /usr/local/bin/npm && test ! -e /usr/local/lib/node_modules

# Hardening: no shell, no package manager and no network tools in the final image
# (busybox provides sh, wget, nc, ...). Must stay the last RUN instruction.
# node only needs musl, libstdc++ and libgcc (it ships its own OpenSSL, zlib, CA list and ICU
# time-zone data, so no tzdata either): apk removes itself together with the unused base libraries,
# which keeps /lib/apk/db/installed accurate for image scanners.
RUN apk del --no-cache apk-tools libapk libssl3 libcrypto3 ssl_client zlib ca-certificates-bundle \
      scanelf musl-utils \
 && node --version >/dev/null \
 && test ! -e /usr/lib/libssl.so.3 && test ! -e /usr/lib/libcrypto.so.3 && test ! -e /usr/lib/libz.so.1 \
 && test ! -e /usr/share/zoneinfo && test -f /lib/apk/db/installed \
 && rm -rf /sbin/apk /etc/apk /lib/apk/exec /usr/share/apk /var/cache/apk /usr/bin/ssl_client \
 && /bin/busybox rm -f $(/bin/busybox --list-full | /bin/busybox sed "s|^|/|") \
 && /bin/busybox rm -f /bin/busybox

EXPOSE 3000

USER node

CMD ["node", "dist/prod/src/prod-src-server.js"]

# Final image: the prepared root filesystem as ONE layer. Files removed above (OpenSSL, zlib,
# apk, busybox) are really gone instead of only being hidden by a later layer.
FROM scratch AS runtime
LABEL org.opencontainers.image.version="5.9.11"
COPY --from=runtime_root / /
ENV PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin \
    NODE_ENV=production
WORKDIR /app
USER node
EXPOSE 3000
CMD ["node", "dist/prod/src/prod-src-server.js"]
