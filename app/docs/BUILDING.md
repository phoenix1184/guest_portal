# Building the images

This guide covers building, testing and updating the two Docker images:

| Image | Directory | Entry points |
|---|---|---|
| `guest-portal` | `app/` | `dist/prod/src/prod-src-server.js` (server; the expiry cleanup runs inside as a worker) |
| `guest-portal-admin` (optional) | `admin/` | `dist/admin-prod-src-server.js` |

## Requirements

- Docker with BuildKit (default in current Docker versions)
- Internet access during the build (`npm ci`, `npm audit`)

## Build the runtime images

From the repository root:

```sh
docker build -t guest-portal:local app
docker build -t guest-portal-admin:local admin
```

For Compose deployments, use the verified images described in the public release section below.

Only the `runtime` stage (the last stage) is built by default. Expected size is about 150 MB per image,
most of it is the Node.js binary itself.

## What the Dockerfiles do

| Stage | Purpose |
|---|---|
| `dependencies` / `build` | `npm ci` and TypeScript build with `tsc` (Node.js 24) |
| `test` (+ helper stages) | full developer test suite, built only on request (`--target test`) |
| `bundle` | `npm audit --omit=dev --audit-level=low` (any known vulnerability fails the build), then esbuild bundles every entry point into one self-contained file |
| `node_binary` | source of the `node` binary (`node:24-alpine`), stripped of debug symbols |
| `runtime_root` | `alpine` + `libstdc++`/`libgcc` + `node` binary + bundles + static assets, then hardened |
| `runtime` | `runtime_root` copied into `scratch` as a single layer, so removed files take no space |

The runtime image contains **no** `node_modules`, **no** npm and **no** tests and runs as user `node` (uid 1000).
It works with a read-only root filesystem (`read_only: true` plus a `tmpfs` for `/tmp`).

### Bundling

The bundles are written to the **same paths** as the `tsc` output (`dist/...`), so relative paths in the code
(for example `../../../public`) and external callers of the scripts keep working. Details:

- format ESM, target `node24`, platform `node`
- `pg-native` is marked external (optional native driver, not used)
- a small banner provides `require()` inside the ESM bundle for CommonJS dependencies
- a minimal `package.json` with `"type": "module"` is written into the runtime image
- license comments of bundled dependencies are kept at the end of each bundle (`--legal-comments=eof`)

**Adding a new entry point** (e.g. another script): add it to the esbuild command in the `bundle` stage
and to the `node --check` loop in the `runtime` stage of the Dockerfile.

### Environment checks in the runtime stage

The image build fails if any of these does not hold:

- `node --version` works (the copied binary runs on this Alpine version)
- every entry point exists and parses (`node --check`)
- exactly the expected public assets are present
- no `node_modules`, no npm, no test files, no `inte/` directory, no private branding

These are intentionally light. The real tests are the developer suites below.

### Developer tools (not in the runtime image)

The pre-live reset (`prelive-reset.sh`) builds its script on demand from the `tools` stage
(`docker build --target tools --output type=local,dest=<dir> app`) and mounts it read-only into a
one-off container with the configuration of the service. The runtime image contains the server only.

### Hardening of the runtime image

- `apk upgrade` runs before the runtime packages are installed, so a rebuild picks up Alpine fixes.
- The last step removes the package manager and busybox: the final image has **no shell, no
  `wget`/`nc` and no `apk`**. Only `node`, musl, `libstdc++`/`libgcc` and the bundle remain.
- `node` ships its own OpenSSL, zlib, CA certificates and ICU time-zone data (`TZ` works without
  `tzdata`), so `apk` removes itself together with `libssl3`, `libcrypto3`, `zlib`,
  `ca-certificates-bundle` and friends; the build fails if one of them is still present.
  `/lib/apk/db/installed` is kept as a plain package list so image scanners still see the OS packages.
- Health checks must therefore use the exec form (`["CMD", "node", "-e", …]`), see `compose.yaml`.
- Run the containers with `read_only: true`, a `tmpfs` for `/tmp`, `no-new-privileges` and
  `cap_drop: [ALL]` (as in `compose.yaml`); the applications never write to disk.

## Developer tests

```sh
# portal: unit and HTTP tests (needs a local test configuration)
cp app/inte/guest-portal.test.env.example app/inte/guest-portal.test.env
app/inte/test.sh

# portal: database integration tests (needs a PostgreSQL test database, see the .env.example)
app/inte/test-db.sh

# admin: full suite (needs the portal sources as a named build context)
docker build --target test --build-context app_source=app admin

# browser end-to-end tests: portal + admin in Chromium against an isolated test stack
app/inte/e2e/e2e.sh
```

The end-to-end tests have their own runner image (Playwright) and compose file; `app/.dockerignore`
keeps `app/inte/e2e/` out of the portal build context. See [../inte/e2e/README.md](../inte/e2e/README.md).

`app/inte/test.sh` builds the `test` stage with the admin sources as the named context `admin_source`;
the admin suite needs the portal sources as `app_source`.

## Updating Node.js, Alpine or esbuild

Base images are pinned by tag **and** digest via build arguments at the top of both Dockerfiles:

```dockerfile
ARG NODE_IMAGE=node:24-alpine@sha256:...
ARG ALPINE_IMAGE=alpine:3.24@sha256:...
```

1. Pull the new Node image and check its Alpine version, the runtime Alpine **must match** (the `node`
   binary is linked against that musl/libstdc++):

   ```sh
   docker pull node:24-alpine
   docker run --rm --entrypoint cat node:24-alpine /etc/alpine-release
   docker image inspect node:24-alpine -f '{{index .RepoDigests 0}}'
   docker pull alpine:3.24 && docker image inspect alpine:3.24 -f '{{index .RepoDigests 0}}'
   ```

2. Update `NODE_IMAGE` and `ALPINE_IMAGE` in `app/Dockerfile` and `admin/Dockerfile`.
3. For esbuild: `npm install --save-dev --save-exact esbuild@<version>` in `app/` and `admin/`.
4. Rebuild and run the developer tests.

For a one-off build with other base images you can override the arguments instead:

```sh
docker build --build-arg NODE_IMAGE=node:24-alpine --build-arg ALPINE_IMAGE=alpine:3.24 -t guest-portal:local app
```

## Checking a built image

```sh
docker images guest-portal:local
docker run --rm --entrypoint node guest-portal:local --version
docker run --rm --entrypoint node guest-portal:local -e 'console.log(require("fs").readdirSync("/app/dist", { recursive: true }).join("\n"))'
# a running container has no shell either: use node for inspection
docker exec <container> node -e 'console.log(process.versions.node)'
```

## Troubleshooting

| Symptom | Cause / fix |
|---|---|
| `npm audit` fails in the `bundle` stage | a dependency has a known vulnerability: update it (`npm update`, `npm audit fix`) and rebuild |
| `Dynamic require of "…" is not supported` at runtime | a CommonJS dependency needs `require()`; check that the esbuild banner is still present |
| `Error loading shared library` / `node: not found` | Alpine version of `ALPINE_IMAGE` does not match the one of `NODE_IMAGE` |
| `ENOENT … public/…` at runtime | bundle not written to the same path as the `tsc` output, check `--outbase`/`--outfile` |
| admin `test` build fails with `app_source` not found | pass `--build-context app_source=app` |
| `exec: "sh": executable file not found` | intended: the images contain no shell. Use `docker exec <container> node -e '…'` and exec-form health checks |

## Public release 5.9.10

From a clean checkout, run `bash deploy/release.sh --verify-only` on a dedicated Docker builder with Bash, Node.js, Python 3, OpenSSL, Compose and BuildKit. This checks isolation, dependencies, both test suites and desktop and mobile workflows against separate PostgreSQL 19 databases. It leaves existing release tags intact. The working directory is removed after a successful run and kept with its logs after a failure. A tagging run (without `--verify-only`) writes `release-manifest.json` (version, image IDs, test counts) into the checkout.

Run `bash deploy/release.sh` on a builder without conflicting tags to repeat verification and tag the tested images as `guest-portal:5.9.10` and `guest-portal-admin:5.9.10`. This does not publish or deploy them. Compose expects these images locally; load both for an installation with administration. Development builds tagged `local` are not release artifacts.
