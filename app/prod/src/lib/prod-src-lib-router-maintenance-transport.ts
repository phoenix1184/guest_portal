import type { MikroTikClientConfig } from './prod-src-lib-mikrotik-client.js';
import { createRouterReconciliationSnapshot } from './prod-src-lib-router-reconciliation-snapshot.js';
import { readMikrotikTlsConfig, validateMikrotikBaseUrl } from './prod-src-lib-mikrotik-tls-config.js';
import { createMikrotikFetch, type MikroTikFetch } from './prod-src-lib-mikrotik-tls-transport.js';
import type { RestoredRouterAccount } from './prod-src-lib-router-access-restoration.js';
import type { RouterEntry, RouterSnapshot } from './prod-src-lib-guest-revocation.js';

function fail(code: string): never { throw new Error(code); }
export function parseImportedRouterExpiry(comment: unknown): string | null {
  if (comment === undefined || comment === '') return null;
  if (typeof comment !== 'string' || comment.length > 4096) fail('MAINTENANCE_IMPORT_EXPIRY_INVALID');
  const markers = comment.split(' | ').filter(part => part.includes('gp-expiry-'));
  if (markers.length === 0) return null;
  if (markers.length !== 1) fail('MAINTENANCE_IMPORT_EXPIRY_INVALID');
  const match = /^gp-expiry-v1=(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)$/.exec(markers[0]!);
  if (!match) fail('MAINTENANCE_IMPORT_EXPIRY_INVALID');
  const value = match[1]!;
  const at = Date.parse(value);
  if (!Number.isFinite(at) || new Date(at).toISOString() !== value) fail('MAINTENANCE_IMPORT_EXPIRY_INVALID');
  return value;
}

function identity(value: unknown): value is string {
  return typeof value === 'string' && /^\*[a-fA-F0-9]+$/.test(value) && !/^\*0+$/.test(value);
}
function managed(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 160) return false;
  const parts = /^guest-([1-9][0-9]*)-([1-9][0-9]*)-[a-f0-9]{8}$/.exec(value);
  return !!parts && [parts[1],parts[2]].every(part => Number.isSafeInteger(Number(part)) && Number(part) <= 2147483647);
}
function profile(value: unknown): value is string {
  return typeof value === 'string' && !!value.trim() && value.length <= 128 && !/[\x00-\x1f\x7f]/.test(value);
}
// Pure parser: importing the extension worker would also import its database pool.
// Unlimited, missing, fractional and overflowing limits are never accepted here.
function duration(value: unknown): number {
  if (typeof value !== 'string' || !value || value.length > 80) fail('MAINTENANCE_ROUTER_LIMIT_INVALID');
  const clock = /^(?:(\d+)w)?(?:(\d+)d)?(\d+):(\d{2}):(\d{2})$/.exec(value);
  let seconds: number;
  if (clock) {
    if (Number(clock[4]) > 59 || Number(clock[5]) > 59) fail('MAINTENANCE_ROUTER_LIMIT_INVALID');
    seconds = Number(clock[1] || 0)*604800 + Number(clock[2] || 0)*86400 + Number(clock[3])*3600 + Number(clock[4])*60 + Number(clock[5]);
  } else {
    const parts = /^(?:(\d+)w)?(?:(\d+)d)?(?:(\d+)h)?(?:(\d+)m)?(?:(\d+)s)?$/.exec(value);
    if (!parts || !parts.slice(1).some(part => part !== undefined)) fail('MAINTENANCE_ROUTER_LIMIT_INVALID');
    seconds = parts.slice(1).reduce((sum,part,index) => sum + Number(part || 0)*[604800,86400,3600,60,1][index]!,0);
  }
  if (!Number.isSafeInteger(seconds) || seconds < 1 || seconds > 2147483647) fail('MAINTENANCE_ROUTER_LIMIT_INVALID');
  return seconds;
}

// Construction validates existing configuration/CA files but starts no network IO.
// Snapshot, exact-name lookup, one-shot creation and claim-checked removal only.
// No login, PATCH, arbitrary endpoint, retry loop or additional polling capability.
export function createRouterMaintenanceTransport(config: MikroTikClientConfig, options: {
  fetcher?: MikroTikFetch; allowTestTransport?: boolean;
} = {}) {
  if (!config || typeof config.username !== 'string' || !config.username.trim() ||
      typeof config.password !== 'string' || !config.password.trim()) fail('MAINTENANCE_ROUTER_CONFIGURATION_INVALID');
  const fetcher = options.fetcher;
  const mock = options.allowTestTransport === true && typeof fetcher === 'function' && fetcher !== fetch;
  const observed = createRouterReconciliationSnapshot(config,{ fetcher,allowTestTransport: options.allowTestTransport });
  const tls = readMikrotikTlsConfig(config.baseUrl);
  const baseUrl = validateMikrotikBaseUrl(config.baseUrl,tls.ssl).toString().replace(/\/+$/,'');
  const timeoutMs = config.timeoutMs ?? 15000;
  const transport = createMikrotikFetch(baseUrl,tls,fetcher ?? fetch);
  const authorization = 'Basic ' + Buffer.from(config.username + ':' + config.password).toString('base64');
  function allowed(): void {
    const test = process.env.APP_ENV?.trim() === 'test';
    if (test && !mock || !test && mock) fail('MAINTENANCE_ROUTER_TEST_TRANSPORT_BLOCKED');
  }
  async function request(path: '/ip/hotspot/user/print' | '/ip/hotspot/user', method: 'POST' | 'PUT', body: unknown, signal: AbortSignal): Promise<unknown> {
    allowed(); signal.throwIfAborted();
    if (!(path === '/ip/hotspot/user/print' && method === 'POST' || path === '/ip/hotspot/user' && method === 'PUT')) fail('MAINTENANCE_ROUTER_REQUEST_INVALID');
    try {
      const response = await transport(baseUrl + path,{ method,redirect: 'error',
        headers: { Authorization: authorization,'Content-Type': 'application/json' },body: JSON.stringify(body),
        signal: AbortSignal.any([signal,AbortSignal.timeout(timeoutMs)]) });
      signal.throwIfAborted();
      if (!response.ok) fail('MAINTENANCE_ROUTER_UNAVAILABLE');
      const value: unknown = await response.json();
      signal.throwIfAborted(); return value;
    } catch {
      fail(signal.aborted ? 'MAINTENANCE_ROUTER_ABORTED' : 'MAINTENANCE_ROUTER_UNAVAILABLE');
    }
  }
  async function lookup(username: string, signal: AbortSignal): Promise<readonly RestoredRouterAccount[]> {
    if (!managed(username)) fail('MAINTENANCE_ROUTER_IDENTITY_CONFLICT');
    const values = await request('/ip/hotspot/user/print','POST',{
      '.proplist': ['.id','name','profile','limit-uptime','comment'],'.query': ['name=' + username]
    },signal);
    if (!Array.isArray(values) || values.length > 1) fail('MAINTENANCE_ROUTER_IDENTITY_CONFLICT');
    const result = values.map((value: unknown): RestoredRouterAccount => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) fail('MAINTENANCE_ROUTER_IDENTITY_CONFLICT');
      const row = value as Record<string,unknown>;
      if (!identity(row['.id']) || row.name !== username || !profile(row.profile)) fail('MAINTENANCE_ROUTER_IDENTITY_CONFLICT');
      return Object.freeze({ id: row['.id'],username,profile: row.profile,limitUptimeSeconds: duration(row['limit-uptime']),expiresAt: parseImportedRouterExpiry(row.comment) });
    });
    signal.throwIfAborted(); return Object.freeze(result);
  }
  return Object.freeze({
    transportWarning: observed.transportWarning,
    async snapshot(signal: AbortSignal) { allowed(); return observed.snapshot(signal); },
    async remove(kind: keyof RouterSnapshot, entry: RouterEntry,
      signal: AbortSignal, assertClaim: () => Promise<void>): Promise<void> {
      const resources = { users: '/ip/hotspot/user', sessions: '/ip/hotspot/active', cookies: '/ip/hotspot/cookie' };
      if (!Object.hasOwn(resources,kind) || !entry || !identity(entry.id) ||
          !managed(entry.username) || typeof assertClaim !== 'function') fail('MAINTENANCE_ROUTER_REQUEST_INVALID');
      allowed(); signal.throwIfAborted(); await assertClaim();
      const current = await observed.snapshot(signal);
      const found = current[kind].find(value => value.id === entry.id);
      if (!found) return;
      if (found.username !== entry.username) fail('MAINTENANCE_ROUTER_IDENTITY_CONFLICT');
      await assertClaim();
      signal.throwIfAborted();
      try {
        const response = await transport(baseUrl + resources[kind] + '/remove',{
          method: 'POST', redirect: 'error',
          headers: { Authorization: authorization, 'Content-Type': 'application/json' }, body: JSON.stringify({ '.id': entry.id }),
          signal: AbortSignal.any([signal,AbortSignal.timeout(timeoutMs)])
        });
        await response.body?.cancel();
      } catch {
        // A lost or rejected response never triggers a second removal request.
      }
      signal.throwIfAborted();
      await assertClaim();
      const after = await observed.snapshot(signal);
      if (after[kind].some(value => value.id === entry.id)) fail('MAINTENANCE_ROUTER_REMOVAL_UNCONFIRMED');
    },
    async readImportAccount(username: string, signal: AbortSignal,
      encrypt: (value: string) => { ciphertext: string; iv: string; tag: string }) {
      if (!managed(username) || typeof encrypt !== 'function') fail('MAINTENANCE_IMPORT_INPUT_INVALID');
      const values = await request('/ip/hotspot/user/print','POST',{
        '.proplist': ['.id','name','profile','password','mac-address','disabled','limit-uptime','uptime','comment'],
        '.query': ['name=' + username]
      },signal);
      if (!Array.isArray(values) || values.length > 1) fail('MAINTENANCE_ROUTER_IDENTITY_CONFLICT');
      if (values.length === 0) return null;
      if (!values[0] || typeof values[0] !== 'object' || Array.isArray(values[0])) fail('MAINTENANCE_IMPORT_ACCOUNT_INVALID');
      const row = values[0] as Record<string,unknown>;
      if (!identity(row['.id']) || row.name !== username || !profile(row.profile) ||
          ![true,false,'true','false'].includes(row.disabled as boolean | string) ||
          typeof row.password !== 'string' || row.password.length > 1024) fail('MAINTENANCE_IMPORT_ACCOUNT_INVALID');
      const disabled = row.disabled === true || row.disabled === 'true';
      const expiresAt = parseImportedRouterExpiry(row.comment);
      const mac = row['mac-address'];
      if (mac !== undefined && mac !== '' && (typeof mac !== 'string' || !/^(?:[a-fA-F0-9]{2}:){5}[a-fA-F0-9]{2}$/.test(mac))) fail('MAINTENANCE_IMPORT_ACCOUNT_INVALID');
      const timerValue = (key: string): string | null => {
        const value = row[key];
        if (value === undefined || value === '') return null;
        if (typeof value !== 'string' || value.length > 80 || !/^[0-9wdhms:]+$/.test(value)) fail('MAINTENANCE_IMPORT_ACCOUNT_INVALID');
        return value;
      };
      let credential: { ciphertext: string; iv: string; tag: string } | null = null;
      if (row.password.length > 0) {
        try {
          const sealed = encrypt(row.password);
          if (!sealed || ['ciphertext','iv','tag'].some(key => typeof sealed[key as keyof typeof sealed] !== 'string' || !sealed[key as keyof typeof sealed].length || sealed[key as keyof typeof sealed].length > 4096)) fail('MAINTENANCE_IMPORT_ENCRYPTION_FAILED');
          credential = Object.freeze({ ciphertext: sealed.ciphertext, iv: sealed.iv, tag: sealed.tag });
        } catch { fail('MAINTENANCE_IMPORT_ENCRYPTION_FAILED'); }
      }
      signal.throwIfAborted();
      return Object.freeze({
        username, registrationId: Number(username.split('-')[1]), deviceId: Number(username.split('-')[2]),
        routerId: row['.id'], profile: row.profile, disabled,
        macAddress: typeof mac === 'string' && mac !== '' && mac !== '00:00:00:00:00:00' ? mac.toUpperCase() : null,
        ...(expiresAt === null ? {} : { expiresAt }),
        limitUptime: timerValue('limit-uptime'), uptime: timerValue('uptime'), credential
      });
    },
    lookup,
    async create(input: { username: string; password: string; profile: string; limitUptime: string; comment: string }, signal: AbortSignal): Promise<RestoredRouterAccount> {
      if (!input || !managed(input.username) || !profile(input.profile) || typeof input.password !== 'string' ||
          !input.password.length || input.password.length > 1024 || typeof input.limitUptime !== 'string' ||
          !/^[1-9][0-9]*s$/.test(input.limitUptime) || typeof input.comment !== 'string' || input.comment.length > 192) fail('MAINTENANCE_ROUTER_REQUEST_INVALID');
      const comment = /^guest-maintenance:([1-9][0-9]{0,18}):([1-9][0-9]*) \| gp-expiry-v1=(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z)$/.exec(input.comment);
      if (!comment || BigInt(comment[1]) > 9223372036854775807n || comment[2] !== input.username.split('-')[2]) fail('MAINTENANCE_ROUTER_REQUEST_INVALID');
      const expiresAt = parseImportedRouterExpiry(input.comment);
      if (expiresAt === null || Date.parse(expiresAt) <= Date.now()) fail('MAINTENANCE_ROUTER_REQUEST_INVALID');
      const seconds = duration(input.limitUptime);
      if ((await lookup(input.username,signal)).length !== 0) fail('MAINTENANCE_ROUTER_IDENTITY_CONFLICT');
      // Exactly one PUT. All failures from this point are uncertain; no retry,
      // compensating deletion or guessed success is allowed.
      try {
        const value = await request('/ip/hotspot/user','PUT',{
          name: input.username,password: input.password,profile: input.profile,
          'limit-uptime': input.limitUptime,comment: input.comment
        },signal);
        if (!value || typeof value !== 'object' || Array.isArray(value)) fail('MAINTENANCE_ROUTER_CREATE_UNCERTAIN');
        const createdId = (value as Record<string,unknown>)['.id'];
        if (!identity(createdId)) fail('MAINTENANCE_ROUTER_CREATE_UNCERTAIN');
        const accounts = await lookup(input.username,signal);
        if (accounts.length !== 1 || accounts[0].id !== createdId || accounts[0].profile !== input.profile ||
            accounts[0].limitUptimeSeconds !== seconds || accounts[0].expiresAt !== expiresAt) fail('MAINTENANCE_ROUTER_CREATE_UNCERTAIN');
        signal.throwIfAborted(); return accounts[0];
      } catch { fail('MAINTENANCE_ROUTER_CREATE_UNCERTAIN'); }
    }
  });
}
