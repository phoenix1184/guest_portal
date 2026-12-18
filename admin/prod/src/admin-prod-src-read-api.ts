import { readFileSync } from "node:fs";
import { timingSafeEqual } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { Pool } from "pg";

// Read-only API for AI/MCP clients (GET only, bearer token, own secret).
// Returns database facts only; e-mail and phone are masked, MAC and IP are returned in full.

export const READ_API_PREFIX = "/api/read/";

export function maskEmail(value: string | null): string | null {
  if (!value) return null;
  const at = value.lastIndexOf("@");
  if (at < 1) return "***";
  const domain = value.slice(at + 1);
  const dot = domain.lastIndexOf(".");
  const host = dot > 0 ? domain.slice(0, dot) : domain;
  return `${value[0]}***@${host[0] ?? ""}***${dot > 0 ? domain.slice(dot) : ""}`;
}

export function maskPhone(value: string | null): string | null {
  if (!value) return null;
  const s = value.replace(/\s+/g, "");
  return s.length <= 5 ? "***" : `${s.slice(0, 3)}${"*".repeat(s.length - 5)}${s.slice(-2)}`;
}

export function readApiToken(env: NodeJS.ProcessEnv = process.env): string | null {
  let token = env.ADMIN_READ_TOKEN?.trim() ?? "";
  const file = env.ADMIN_READ_TOKEN_FILE?.trim();
  if (!token && file) token = readFileSync(file, "utf8").trim();
  if (!token) return null;
  if (token.length < 32) throw new Error("ADMIN_READ_TOKEN must be at least 32 characters long.");
  return token;
}

function tokenMatches(header: string | undefined, token: string): boolean {
  const m = /^Bearer (.+)$/.exec(header ?? "");
  if (!m) return false;
  const a = Buffer.from(m[1]), b = Buffer.from(token);
  return a.length === b.length && timingSafeEqual(a, b);
}

function int(value: unknown, fallback: number, max: number): number {
  const n = Number(value);
  return Number.isInteger(n) && n >= 0 ? Math.min(n, max) : fallback;
}

const GUEST_SELECT = `
SELECT r.id, r.registration_method AS method, r.full_name AS "fullName", r.email, r.phone, r.status,
  r.is_holiday_guest AS "isHolidayGuest", r.verified_at AS "verifiedAt", r.expires_at AS "expiresAt",
  r.created_at AS "createdAt", r.access_revoked_at AS "accessRevokedAt",
  EXISTS (SELECT 1 FROM public.hotspot_logins l WHERE l.registration_id=r.id AND l.active AND l.ends_at>now()) AS "accessActive",
  (SELECT jsonb_build_object('label',q.display_label,'accessType',q.access_type,'hostGuestName',q.host_guest_name)
     FROM public.qr_access_tokens q WHERE q.consumed_registration_id=r.id ORDER BY q.id DESC LIMIT 1) AS qr,
  COALESCE((SELECT jsonb_agg(jsonb_build_object('deviceId',d.id,'mac',d.client_mac,'ip',d.last_ip,'status',d.status,
     'requestType',d.request_type,'activatedAt',d.activated_at) ORDER BY d.id)
     FROM public.registration_devices d WHERE d.registration_id=r.id),'[]'::jsonb) AS devices
FROM public.registrations r`;

type Row = Record<string, unknown> & { email: string | null; phone: string | null };
const mask = ({ email, phone, ...rest }: Row) => ({ ...rest, email: maskEmail(email), phone: maskPhone(phone) });

export function registerReadApi(app: FastifyInstance, pool: Pick<Pool, "connect">, token: string | null, qrTokenTtlMinutes = 15): void {
  if (!token) return;
  // Every query runs in a read-only transaction.
  const query = async (sql: string, params: unknown[] = []) => {
    const client = await pool.connect();
    try {
      await client.query("BEGIN READ ONLY");
      await client.query("SET LOCAL statement_timeout = '5s'");
      const result = await client.query(sql, params);
      await client.query("COMMIT");
      return result.rows;
    } catch (error) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw error;
    } finally { client.release(); }
  };

  app.register(async scope => {
    scope.addHook("onRequest", async (request, reply) => {
      if (request.method !== "GET" || !tokenMatches(request.headers.authorization, token)) {
        return reply.code(401).send({ error: "Read token required." });
      }
    });

    scope.get<{ Querystring: Record<string, string> }>(`${READ_API_PREFIX}guests`, async request => {
      const q = request.query;
      const rows = await query(`${GUEST_SELECT}
        WHERE ($1::text IS NULL OR r.status=$1) AND ($2::boolean IS NOT TRUE OR EXISTS
          (SELECT 1 FROM public.hotspot_logins l WHERE l.registration_id=r.id AND l.active AND l.ends_at>now()))
        ORDER BY r.id DESC LIMIT $3 OFFSET $4`,
        [q.status ?? null, q.active === "true", int(q.limit, 50, 200), int(q.offset, 0, 100000)]);
      return { guests: (rows as Row[]).map(mask) };
    });

    scope.get<{ Params: { id: string } }>(`${READ_API_PREFIX}guests/:id`, async (request, reply) => {
      if (!/^[1-9][0-9]{0,9}$/.test(request.params.id)) return reply.code(400).send({ error: "Invalid id." });
      const id = Number(request.params.id);
      const rows = await query(`${GUEST_SELECT} WHERE r.id=$1`, [id]);
      if (!rows.length) return reply.code(404).send({ error: "Not found." });
      const [logins, events, operations] = await Promise.all([
        query(`SELECT profile, login_method AS "loginMethod", active, starts_at AS "startsAt", ends_at AS "endsAt",
                 device_id AS "deviceId" FROM public.hotspot_logins WHERE registration_id=$1 ORDER BY id`, [id]),
        query(`SELECT occurred_at AS "occurredAt", actor_type AS "actorType", action, result
                 FROM public.admin_audit_log WHERE target_type='registration' AND target_id=$1::text
                 ORDER BY id DESC LIMIT 50`, [id]),
        query(`SELECT operation_type AS "operationType", status, requested_at AS "requestedAt",
                 completed_at AS "completedAt", last_error_code AS "lastErrorCode"
                 FROM public.guest_access_operations WHERE registration_id=$1 ORDER BY requested_at DESC LIMIT 20`, [id])
      ]);
      return { guest: mask(rows[0] as Row), logins, events, operations };
    });

    scope.get<{ Querystring: Record<string, string> }>(`${READ_API_PREFIX}devices`, async request => {
      const mac = request.query.mac?.trim().toUpperCase() || null;
      const rows = await query(`
        SELECT d.id AS "deviceId", d.client_mac AS mac, d.last_ip AS ip, d.status, d.request_type AS "requestType",
          d.activated_at AS "activatedAt", r.id AS "registrationId", r.full_name AS "fullName",
          r.registration_method AS method, r.status AS "registrationStatus"
        FROM public.registration_devices d JOIN public.registrations r ON r.id=d.registration_id
        WHERE ($1::text IS NULL OR upper(d.client_mac)=$1) ORDER BY d.id DESC LIMIT $2`,
        [mac, int(request.query.limit, 100, 500)]);
      return { devices: rows };
    });

    scope.get(`${READ_API_PREFIX}status`, async () => {
      const [registrations, devices, operations, qr] = await Promise.all([
        query(`SELECT status, count(*)::int AS count FROM public.registrations GROUP BY 1 ORDER BY 1`),
        query(`SELECT count(*)::int AS "activeLogins", count(DISTINCT registration_id)::int AS "activeGuests"
                 FROM public.hotspot_logins WHERE active AND ends_at>now()`),
        query(`SELECT status, count(*)::int AS count FROM public.guest_access_operations
                 WHERE status NOT IN ('succeeded') GROUP BY 1 ORDER BY 1`),
        query(`SELECT status, count(*)::int AS count FROM public.qr_access_tokens GROUP BY 1 ORDER BY 1`)
      ]);
      return { now: new Date().toISOString(), registrationsByStatus: registrations, access: devices[0],
        openOperationsByStatus: operations, qrTokensByStatus: qr };
    });

    scope.get(`${READ_API_PREFIX}config`, async () => ({
      adminAuthMode: process.env.ADMIN_AUTH_MODE?.trim() === "trusted-proxy" ? "trusted-proxy" : "local",
      defaultLocale: process.env.DEFAULT_LOCALE ?? null,
      qrTokenTtlMinutes, // validated value from config.qr.tokenTtlMinutes
      guestWifiSsid: process.env.GUEST_WIFI_SSID ?? null,
      note: "SMS_ENABLED and QR_ENABLED belong to the portal service and are not visible here."
    }));

    scope.get<{ Querystring: Record<string, string> }>(`${READ_API_PREFIX}events`, async request => {
      const hours = Math.max(1, int(request.query.hours, 24, 720));
      const rows = await query(`
        SELECT id, occurred_at AS "occurredAt", actor_type AS "actorType", action, target_type AS "targetType",
          target_id AS "targetId", result FROM public.admin_audit_log
        WHERE occurred_at>now()-make_interval(hours=>$1) ORDER BY id DESC LIMIT $2`,
        [hours, int(request.query.limit, 100, 500)]);
      return { events: rows };
    });
  });
}
