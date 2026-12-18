# Install without Docker Compose (plain `docker run`)

Use this only if Compose is not an option. The Compose route (`bash deploy/setup.sh`) does the same with less typing.
Nothing here is tied to a Linux distribution or a PostgreSQL version; any PostgreSQL image or server works.
Tested with Docker 29 on Linux (the commands are plain `docker run`/`network`/`volume`).

Run everything from the repository root. You need `.env` first: `bash deploy/setup.sh --no-start` creates it with
random secrets (it also builds the images; skip `--no-start` only if you want Compose to start them).

## 1. Images

```sh
docker build -t guest-portal:local app
docker build -t guest-portal-admin:local admin     # optional admin UI
```

## 2. Networks

The backend network has no internet access and holds the database; the frontend network carries the published
ports and outbound SMTP / router traffic.

```sh
docker network create --internal gp-backend
docker network create gp-frontend
```

## 3. Database

Any PostgreSQL image. Mount the volume where that image keeps its data (`/var/lib/postgresql` for PostgreSQL 18 and
newer, `/var/lib/postgresql/data` for older images).

```sh
docker run -d --name guest-portal-db --network gp-backend --restart unless-stopped \
  --security-opt no-new-privileges:true -v gp-db-data:/var/lib/postgresql \
  -e POSTGRES_PASSWORD="$(openssl rand -hex 16)" postgres:<version>
```

Create roles, database, schema and grants (the script is the same one the Compose route uses). On a fresh server
the flag `--revoke-public-connect` is right; on a shared server read `deploy/postgres/provision.sh` first.

```sh
PSQL="docker exec -i guest-portal-db psql -U postgres" \
  bash deploy/postgres/provision.sh --env-file .env --revoke-public-connect
```

## 4. Environment files

`docker run --env-file` takes values literally, so quotes and trailing comments from `.env` must go. This creates
one file per service and keeps each service's secrets away from the other:

```sh
mkenv() { grep -E '^[A-Z][A-Z0-9_]*=' .env | grep -Ev "$1" \
  | sed -E "s/^([A-Z0-9_]+)='(.*)'\$/\1=\2/; s/^([A-Z0-9_]+)=([^ ]*)[[:space:]]+#.*\$/\1=\2/"; }
mkenv '^(POSTGRES_|ADMIN_DB_PASSWORD|GUEST_PORTAL_DB_|COMPOSE_FILE|ADMIN_LOGIN_|ADMIN_READ_|HA_QR_|GUESTPORTAL_GODMODE|ADMIN_AUTH_|ADMIN_PUBLIC_ORIGIN)' > portal.env
mkenv '^(POSTGRES_|ADMIN_DB_PASSWORD|GUEST_PORTAL_DB_|COMPOSE_FILE|SMTP_|SMS_|HOTSPOT_|MIKROTIK_PASSWORD|GOTIFY_)' > admin.env
chmod 600 portal.env admin.env
set -a; . ./.env; set +a          # database passwords and admin login for the next commands
```

## 5. Portal

Start it on the frontend network, then attach the backend network (a container started on an `--internal` network
would have no outbound access).

```sh
docker run -d --name guest-portal --network gp-frontend --restart unless-stopped \
  --read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges:true \
  --env-file portal.env -e PORT=3000 \
  -e POSTGRES_HOST=guest-portal-db -e POSTGRES_PORT=5432 -e POSTGRES_DB=guest_portal \
  -e POSTGRES_USER=guest_portal_app_runtime -e POSTGRES_PASSWORD="$GUEST_PORTAL_DB_PASSWORD" \
  -p 127.0.0.1:3000:3000 guest-portal:local
docker network connect gp-backend guest-portal
```

## 6. Admin UI (optional)

```sh
docker run -d --name guest-portal-admin --network gp-frontend --restart unless-stopped \
  --read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges:true \
  --env-file admin.env -e PORT=3000 \
  -e ADMIN_AUTH_MODE=local -e ADMIN_PUBLIC_ORIGIN="$ADMIN_PUBLIC_ORIGIN" \
  -e ADMIN_LOGIN_USER="$ADMIN_LOGIN_USER" -e ADMIN_LOGIN_PASSWORD="$ADMIN_LOGIN_PASSWORD" \
  -e POSTGRES_HOST=guest-portal-db -e POSTGRES_PORT=5432 -e POSTGRES_DB=guest_portal \
  -e POSTGRES_USER=guest_portal_admin_runtime -e POSTGRES_PASSWORD="$ADMIN_DB_PASSWORD" \
  -p 127.0.0.1:3001:3000 guest-portal-admin:local
docker network connect gp-backend guest-portal-admin
```

Check: `curl http://127.0.0.1:3000/healthz` (portal) and `curl http://127.0.0.1:3001/healthz` (admin) answer 200.
Then point your TLS reverse proxy at ports 3000 (public) and 3001 (internal only).

## Update

```sh
git pull
docker build -t guest-portal:local app && docker build -t guest-portal-admin:local admin
MIGRATE_PSQL="docker exec -i guest-portal-db psql" bash deploy/migrate.sh
docker rm -f guest-portal guest-portal-admin     # then repeat steps 5 and 6 (data stays in the volume)
```

## Remove

```sh
docker rm -f guest-portal guest-portal-admin guest-portal-db
docker network rm gp-backend gp-frontend
docker volume rm gp-db-data          # deletes all guest data
```
