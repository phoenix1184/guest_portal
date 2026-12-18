# Guest Portal - optional admin service
#
# Stages:
#   app_test_artifacts   test-only, needs the named build context "app_source"
#   build                TypeScript build (node 24)
#   public-test / test   developer test suites (docker build --target test ...)
#   bundle               esbuild bundle of the production entry point + npm audit
#   runtime_root         Alpine + node binary + bundle, then hardened (no shell, no apk)
#   runtime  (default)   runtime_root flattened into one layer, no node_modules, no npm
#
# Only the runtime stage is built by default. Developer tests are not part of the image build;
# the runtime stage runs a few environment checks only.

ARG NODE_IMAGE=node:24.24.0-alpine3.24@sha256:0a86784c21bbebb1d901d01fcfb06659da580c0d7e81a712d93e4fa2fb3a89f0
ARG ALPINE_IMAGE=alpine:3.24@sha256:f59abe656b692d901e184be3445e084786602108599d2a51d229c0f5a48c71bf

# Private cross-service test artifacts; unused by public-test and runtime.
FROM ${NODE_IMAGE} AS app_test_artifacts
WORKDIR /app
COPY --from=app_source /package.json /package-lock.json ./
RUN npm ci --ignore-scripts --include=dev
COPY --from=app_source /tsconfig.json ./
COPY --from=app_source /prod/src ./prod/src
COPY --from=app_source /inte/src ./inte/src
RUN node node_modules/typescript/bin/tsc -p tsconfig.json

FROM ${NODE_IMAGE} AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts
COPY tsconfig.json ./
COPY prod/src ./prod/src
COPY prod/src/admin.css ./public/admin.css
RUN npm run typecheck
RUN npm run build:production

FROM build AS public-test
COPY public-basics.test.mjs ./public-basics.test.mjs
RUN npm run audit:production && npm run test:public

FROM public-test AS test
COPY inte ./inte
# Modules that must stay identical in app and admin (checked by inte/i18n.test.mjs and inte/shared-modules.test.mjs)
COPY --from=app_source /prod/src/lib/prod-src-lib-i18n.ts ./inte/app-sources/prod-src-lib-i18n.ts
COPY --from=app_source /prod/src/lib/prod-src-lib-router-reconciliation.ts ./inte/app-sources/prod-src-lib-router-reconciliation.ts
COPY --from=app_source /prod/src/lib/prod-src-lib-branding-assets.ts ./inte/app-sources/prod-src-lib-branding-assets.ts
COPY --from=app_source /prod/src/lib/prod-src-lib-router-read-client.ts ./inte/app-sources/prod-src-lib-router-read-client.ts
COPY --from=app_source /prod/src/lib/prod-src-lib-router-reference-inventory.ts ./inte/app-sources/prod-src-lib-router-reference-inventory.ts
COPY --from=app_source /prod/src/lib/prod-src-lib-db-boundary.ts ./inte/app-sources/prod-src-lib-db-boundary.ts
COPY --from=app_test_artifacts /app/dist/prod/src/lib/prod-src-lib-access-extension-worker.js ./inte/app-worker-sources/prod-src-lib-access-extension-worker.js
COPY --from=app_test_artifacts /app/dist/prod/src/lib/prod-src-lib-expiry-cleanup.js ./inte/app-worker-sources/prod-src-lib-expiry-cleanup.js
COPY --from=app_test_artifacts /app/dist/prod/src/lib/prod-src-lib-access-reactivation-worker.js ./inte/app-worker-sources/prod-src-lib-access-reactivation-worker.js
# Many UI tests assert the German catalog texts (the German translation is under test).
ENV DEFAULT_LANGUAGE=de
RUN npm run check:private

# Production bundle at the same path as the tsc output, so ../public/admin.css still resolves.
FROM build AS bundle
RUN npm run audit:production
RUN V=$(node -p "require('./package.json').version") && node node_modules/esbuild/bin/esbuild \
      dist/admin-prod-src-server.js \
      "--define:__APP_VERSION__=\"$V\"" \
      --bundle --platform=node --target=node24 --format=esm \
      --outfile=bundle/dist/admin-prod-src-server.js \
      --minify --keep-names \
      --external:pg-native \
      --legal-comments=eof --log-level=warning \
      "--banner:js=import { createRequire as __guestPortalCreateRequire } from 'node:module'; const require = __guestPortalCreateRequire(import.meta.url);"

FROM ${NODE_IMAGE} AS node_binary
# Debug symbols are not needed at runtime (~18 MB smaller binary).
RUN apk add --no-cache binutils && strip /usr/local/bin/node

FROM ${ALPINE_IMAGE} AS runtime_root

RUN apk upgrade --no-cache \
 && apk add --no-cache libstdc++ libgcc \
 && addgroup -g 1000 node \
 && adduser -u 1000 -G node -s /sbin/nologin -D -H node

COPY --from=node_binary /usr/local/bin/node /usr/local/bin/node

ENV NODE_ENV=production
WORKDIR /app

# The bundle is ESM; a minimal package.json marks .js files as modules.
RUN printf '{"name":"guest-portal-admin","private":true,"type":"module"}\n' > package.json

COPY --from=bundle /app/bundle/dist ./dist
COPY --from=build /app/public/admin.css ./public/admin.css
RUN chmod 0755 public && chmod 0644 public/*

# Environment checks: runtime works, entry point parses, no tests, no private branding,
# no dependencies outside the bundle.
RUN node --version \
 && test -f dist/admin-prod-src-server.js && node --check dist/admin-prod-src-server.js \
 && test -f public/admin.css \
 && test ! -e public-basics.test.mjs && test ! -e tests && test ! -e inte && test ! -e dist/inte \
 && test ! -e private && test ! -e branding \
 && test ! -e node_modules && test ! -e /usr/local/bin/npm && test ! -e /usr/local/lib/node_modules \
 && test -z "$(find dist -type f \( -name '*.test.*' -o -name '*.spec.*' -o -name '*.orig' -o -name '*.rej' \) -print -quit)"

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

USER node
EXPOSE 3000
CMD ["node", "dist/admin-prod-src-server.js"]

# Final image: the prepared root filesystem as ONE layer. Files removed above (OpenSSL, zlib,
# apk, busybox) are really gone instead of only being hidden by a later layer.
FROM scratch AS runtime
LABEL org.opencontainers.image.version="5.9.10"
COPY --from=runtime_root / /
COPY docs/ADMIN_LOGIN.md docs/QR_DISPLAY.md /app/docs/
ENV PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin \
    NODE_ENV=production
WORKDIR /app
USER node
EXPOSE 3000
CMD ["node", "dist/admin-prod-src-server.js"]
