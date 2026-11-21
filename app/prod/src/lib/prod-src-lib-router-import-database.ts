import type { Pool, PoolClient } from 'pg';
import type { RouterSnapshot } from './prod-src-lib-guest-revocation.js';
import { compareRouterState } from './prod-src-lib-router-reconciliation.js';
import type { createRouterMaintenanceTransport } from './prod-src-lib-router-maintenance-transport.js';

type Reader = ReturnType<typeof createRouterMaintenanceTransport>['readImportAccount'];
type Account = NonNullable<Awaited<ReturnType<Reader>>>;
export type RouterImportContext = Readonly<{
  approvalId: string; actor: string; registrationId: number; digest: string;
  targets: readonly Readonly<{ username: string; routerId: string }>[]; signal: AbortSignal;
}>;
const validId = (value: number) => Number.isSafeInteger(value) && value > 0 && value <= 2147483647;
const routerId = (value: string) => typeof value === 'string' && /^\*[a-fA-F0-9]+$/.test(value) && !/^\*0+$/.test(value);
function fail(code: string): never { throw new Error(code); }
function importedExpiry(account: Account): string | null {
  const value = account.expiresAt;
  if (value === undefined) return null;
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value) ||
      !Number.isFinite(Date.parse(value)) || new Date(value).toISOString() !== value) fail('ROUTER_IMPORT_EXPIRY_INVALID');
  if (Date.parse(value) <= Date.now()) fail('ROUTER_IMPORT_ACCESS_EXPIRED');
  return value;
}


// Internal executor only. The protected API and worker must create an actor-bound
// router_import_confirmed approval. This constructor performs no IO.
// Requires migration 024; never changes a router or overwrites an existing guest.
export function createRouterImportDatabase(options: {
  pool: Pick<Pool, 'connect'>;
  readAccount: (username: string, signal: AbortSignal) => Promise<Account | null>;
  snapshot: (signal: AbortSignal) => Promise<RouterSnapshot>;
}) {
  if (typeof options?.pool?.connect !== 'function' || typeof options.readAccount !== 'function' || typeof options.snapshot !== 'function') fail('ROUTER_IMPORT_CONFIGURATION_INVALID');
  async function query(client: PoolClient, text: string, values: unknown[] = []) {
    return client.query({ text, values, query_timeout: 12000 } as import('pg').QueryConfig & { query_timeout: number });
  }
  async function acquire(): Promise<PoolClient> {
    let expired = false, timer: ReturnType<typeof setTimeout> | undefined;
    const connection = options.pool.connect().then(client => {
      if (expired) { client.release(true); fail('ROUTER_IMPORT_ACQUIRE_TIMEOUT'); }
      return client;
    });
    try { return await Promise.race([connection, new Promise<PoolClient>((_resolve, reject) => {
      timer = setTimeout(() => { expired = true; reject(new Error('ROUTER_IMPORT_ACQUIRE_TIMEOUT')); }, 5000);
    })]); } finally { if (timer !== undefined) clearTimeout(timer); }
  }
  return Object.freeze({
    async execute(context: RouterImportContext) {
      if (!context || !validId(context.registrationId) || typeof context.actor !== 'string' || !context.actor.trim() || context.actor.trim() !== context.actor || context.actor.length > 256 || /[\x00-\x1f\x7f]/.test(context.actor) || context.actor.startsWith('system:') ||
          typeof context.approvalId !== 'string' || !/^[1-9][0-9]{0,18}$/.test(context.approvalId) || BigInt(context.approvalId) > 9223372036854775807n || !/^[a-f0-9]{64}$/.test(context.digest) ||
          !Array.isArray(context.targets) || context.targets.length < 1 || context.targets.length > 100) fail('ROUTER_IMPORT_SELECTION_INVALID');
      const targets = context.targets.map(target => {
        const match = target && typeof target.username === 'string' && /^guest-([1-9][0-9]*)-([1-9][0-9]*)-[a-f0-9]{8}$/.exec(target.username);
        if (!match || Number(match[1]) !== context.registrationId || !validId(Number(match[2])) || !routerId(target.routerId)) fail('ROUTER_IMPORT_SELECTION_INVALID');
        return { username: target.username, routerId: target.routerId, deviceId: Number(match[2]) };
      }).sort((a, b) => a.username.localeCompare(b.username));
      if (new Set(targets.map(target => target.username)).size !== targets.length || new Set(targets.map(target => target.deviceId)).size !== targets.length || new Set(targets.map(target => target.routerId)).size !== targets.length) fail('ROUTER_IMPORT_SELECTION_INVALID');
      const approved = targets.map(({ username, routerId }) => ({ username, routerId }));
      const ids = targets.map(target => target.deviceId);
      const names = targets.map(target => target.username);
      const owned = new RegExp('^guest-' + context.registrationId + '-[1-9][0-9]*-[a-f0-9]{8}$');
      async function verifyRouter() {
        context.signal.throwIfAborted();
        const snapshot = await options.snapshot(context.signal);
        compareRouterState([], snapshot);
        const actual = snapshot.users.filter(entry => owned.test(entry.username)).map(entry => ({ username: entry.username, routerId: entry.id })).sort((a, b) => a.username.localeCompare(b.username));
        if (JSON.stringify(actual) !== JSON.stringify(approved)) fail('ROUTER_IMPORT_PLAN_CHANGED');
      }
      context.signal.throwIfAborted();
      const client = await acquire();
      let begun = false, discard = true;
      try {
        context.signal.throwIfAborted();
        await query(client, 'BEGIN'); begun = true;
        await query(client, "SET LOCAL lock_timeout='3s'");
        await query(client, "SET LOCAL statement_timeout='12s'");
        await query(client, "SET LOCAL idle_in_transaction_session_timeout='15s'");
        const database = await query(client, 'SELECT current_database() AS name');
        if (!['guest_portal', 'guest_portal_test'].includes(database.rows[0]?.name)) fail('ROUTER_IMPORT_DATABASE_INVALID');
        const lock = await query(client, 'SELECT pg_try_advisory_xact_lock($1::bigint) AS locked', [context.registrationId]);
        if (lock.rows[0]?.locked !== true) fail('ROUTER_IMPORT_LOCK_BUSY');
        async function pinned() {
          context.signal.throwIfAborted();
          const approval = await query(client, `SELECT id FROM public.admin_audit_log WHERE id=$1::bigint
            AND actor_type='authentik_user' AND actor_id=$2 AND action='router_import_confirmed' AND result='success'
            AND target_type='registration' AND target_id=$3::text AND metadata_json->>'schemaVersion'='1'
            AND metadata_json->>'state'='executing' AND metadata_json->'plan'->>'digest'=$4
            AND metadata_json->'plan'->>'registrationId'=$3::text AND metadata_json->'plan'->'targets'=$5::jsonb
            AND (metadata_json->'plan'->>'expiresAt')::numeric>extract(epoch FROM clock_timestamp())*1000
            AND (metadata_json->>'leaseUntil')::numeric>extract(epoch FROM clock_timestamp())*1000 FOR UPDATE`,
            [context.approvalId, context.actor, context.registrationId, context.digest, JSON.stringify(approved)]);
          if (approval.rows.length !== 1) fail('ROUTER_IMPORT_APPROVAL_INVALID');
        }
        await pinned();
        const existing = await query(client, `SELECT 1 FROM public.registrations WHERE id=$1
          UNION ALL SELECT 1 FROM public.registration_devices WHERE id=ANY($2::int[])
          UNION ALL SELECT 1 FROM public.hotspot_logins WHERE mikrotik_username=ANY($3::text[]) LIMIT 1`, [context.registrationId, ids, names]);
        if (existing.rows.length) fail('ROUTER_IMPORT_TARGET_EXISTS');
        // Consume sequence watermarks; never reset sequences or reuse future IDs.
        const sequence = await query(client, `SELECT nextval('public.registrations_id_seq') AS registration_watermark, nextval('public.registration_devices_id_seq') AS device_watermark`);
        if (BigInt(sequence.rows[0].registration_watermark) < BigInt(context.registrationId) || BigInt(sequence.rows[0].device_watermark) < BigInt(Math.max(...ids))) fail('ROUTER_IMPORT_ID_OUTSIDE_ALLOCATED_RANGE');
        await verifyRouter();
        const accounts: Account[] = [];
        for (const target of targets) {
          const account = await options.readAccount(target.username, context.signal);
          if (!account || account.username !== target.username || account.routerId !== target.routerId || account.registrationId !== context.registrationId || account.deviceId !== target.deviceId || typeof account.disabled !== 'boolean' || typeof account.profile !== 'string' || !account.profile.trim() || account.profile.length > 128 || /[\x00-\x1f\x7f]/.test(account.profile)) fail('ROUTER_IMPORT_PLAN_CHANGED');
          if (account.macAddress !== null && (typeof account.macAddress !== 'string' || !/^(?:[A-F0-9]{2}:){5}[A-F0-9]{2}$/.test(account.macAddress))) fail('ROUTER_IMPORT_ACCOUNT_INVALID');
          if (account.credential !== null && ['ciphertext', 'iv', 'tag'].some(key => typeof account.credential![key as keyof NonNullable<Account['credential']>] !== 'string' || !account.credential![key as keyof NonNullable<Account['credential']>].length)) fail('ROUTER_IMPORT_ACCOUNT_INVALID');
          importedExpiry(account);
          accounts.push(account);
        }
        const macs = accounts.map(account => account.macAddress).filter(value => value !== null);
        if (new Set(macs).size !== macs.length) fail('ROUTER_IMPORT_DUPLICATE_MAC');
        await pinned();
        const marked = accounts.filter(account => account.expiresAt !== undefined);
        const hasFallback = marked.length !== accounts.length;
        if (marked.length === 0) {
          await query(client, `INSERT INTO public.registrations(id, registration_method, status, email, phone, full_name, client_mac, access_duration_hours, verified_at, expires_at)
            VALUES($1,'router_import','verified',NULL,NULL,NULL,$2,24,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP + interval '24 hours')`, [context.registrationId, accounts[0].macAddress]);
        } else {
          const latest = new Date(Math.max(...marked.map(account => Date.parse(importedExpiry(account)!)))).toISOString();
          await query(client, `INSERT INTO public.registrations(id, registration_method, status, email, phone, full_name, client_mac, access_duration_hours, verified_at, expires_at)
            VALUES($1,'router_import','verified',NULL,NULL,NULL,$2,NULL,NULL,
              GREATEST($3::timestamptz,CASE WHEN $4::boolean THEN CURRENT_TIMESTAMP + interval '24 hours' ELSE NULL END))`,
            [context.registrationId, accounts[0].macAddress, latest, hasFallback]);
        }
        for (const account of accounts) {
          await pinned();
          await query(client, `INSERT INTO public.registration_devices(id, registration_id, client_mac, status, request_type, verified_at, activated_at)
            VALUES($1,$2,$3,$4,'router_import',CURRENT_TIMESTAMP,CASE WHEN $4='active' THEN CURRENT_TIMESTAMP ELSE NULL END)`, [account.deviceId, context.registrationId, account.macAddress, account.disabled ? 'cancelled' : 'active']);
          const endsAt = importedExpiry(account);
          if (endsAt === null) {
            await query(client, `INSERT INTO public.hotspot_logins(registration_id, device_id, mikrotik_username, mikrotik_user_id, profile, login_method, active, starts_at, ends_at, password_ciphertext, password_iv, password_tag)
              VALUES($1,$2,$3,$4,$5,'router_import',$6,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP + interval '24 hours',$7,$8,$9)`, [context.registrationId, account.deviceId, account.username, account.routerId, account.profile, !account.disabled, account.credential?.ciphertext ?? null, account.credential?.iv ?? null, account.credential?.tag ?? null]);
          } else {
            await query(client, `INSERT INTO public.hotspot_logins(registration_id, device_id, mikrotik_username, mikrotik_user_id, profile, login_method, active, starts_at, ends_at, password_ciphertext, password_iv, password_tag)
              VALUES($1,$2,$3,$4,$5,'router_import',$6,NULL,$10::timestamptz,$7,$8,$9)`, [context.registrationId, account.deviceId, account.username, account.routerId, account.profile, !account.disabled, account.credential?.ciphertext ?? null, account.credential?.iv ?? null, account.credential?.tag ?? null, endsAt]);
          }
        }
        await verifyRouter();
        await pinned();
        for (const account of marked) {
          const fresh = await options.readAccount(account.username, context.signal);
          if (!fresh || fresh.routerId !== account.routerId || fresh.username !== account.username || fresh.deviceId !== account.deviceId ||
              fresh.registrationId !== account.registrationId || fresh.disabled !== account.disabled || fresh.profile !== account.profile ||
              importedExpiry(fresh) !== importedExpiry(account)) fail('ROUTER_IMPORT_PLAN_CHANGED');
        }
        const metadata = { approvalId: context.approvalId, digest: context.digest, deviceIds: ids, routerChanged: false, expiryUnknown: false,
          accessTimeSource: marked.length === 0 ? 'import_time_fallback' : hasFallback ? 'mixed_router_expiry_and_fallback' : 'router_expiry_marker',
          accessDurationHours: marked.length === 0 ? 24 : null,
          routerState: accounts.map(account => ({ username: account.username, profile: account.profile, disabled: account.disabled, limitUptime: account.limitUptime, uptime: account.uptime,
            ...(account.expiresAt === undefined ? {} : { expiresAt: account.expiresAt, accessTimeSource: 'router_expiry_marker' }) })) };
        const audit = await query(client, `INSERT INTO public.admin_audit_log(actor_type, actor_id, action, target_type, target_id, result, metadata_json)
          VALUES('authentik_user',$1,'router_import_completed','registration',$2,'success',$3::jsonb) RETURNING id`, [context.actor, String(context.registrationId), JSON.stringify(metadata)]);
        if (audit.rows.length !== 1) fail('ROUTER_IMPORT_AUDIT_UNCONFIRMED');
        await pinned();
        await query(client, 'COMMIT'); begun = false; discard = false;
        return { registrationId: context.registrationId, deviceIds: ids, databaseChanged: true, routerChanged: false };
      } catch (error) {
        if (begun) await query(client, 'ROLLBACK').catch(() => undefined);
        if (error instanceof Error && /^ROUTER_IMPORT_[A-Z_]+$/.test(error.message)) throw error;
        fail('ROUTER_IMPORT_UNCONFIRMED');
      } finally { client.release(discard); }
    }
  });
}
