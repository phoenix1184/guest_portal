import type { GuestRevocationTransport, RouterEntry, RouterSnapshot } from './admin-prod-src-guest-revocation.js';
import { readRouterExpiry } from './admin-prod-src-router-expiry-comparison.js';

type Kind = keyof RouterSnapshot;
type FetchTransport = (url: string, init: RequestInit) => Promise<Response>;
export type GuestRevocationRouterConfig = { baseUrl: string; username: string; password: string; timeoutMs?: number; ssl?: boolean };
const resources: Record<Kind, string> = { users: '/ip/hotspot/user', sessions: '/ip/hotspot/active', cookies: '/ip/hotspot/cookie' };

export function createGuestRevocationTransport(
  config: GuestRevocationRouterConfig,
  options: { fetcher?: FetchTransport; allowTestTransport?: boolean; includeExpiry?: boolean } = {}
): GuestRevocationTransport {
  const url = new URL(config.baseUrl);
  const ssl = config.ssl ?? true;
  if (typeof ssl !== 'boolean' || url.protocol !== (ssl ? 'https:' : 'http:') || url.username || url.password || url.search || url.hash ||
      !config.username.trim() || !config.password.trim()) {
    throw new Error('Invalid guest revocation router configuration');
  }
  const baseUrl = url.toString().replace(/\/+$/, '');
  const timeoutMs = config.timeoutMs ?? 15000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60000) {
    throw new Error('Invalid router timeout');
  }
  const fetcher: FetchTransport = options.fetcher ?? fetch;
  const authorization = `Basic ${Buffer.from(`${config.username}:${config.password}`).toString('base64')}`;

  async function request(resource: string, body: unknown): Promise<Response> {
    if (process.env.APP_ENV?.trim() === 'test' &&
        !(options.allowTestTransport === true && options.fetcher && options.fetcher !== fetch)) {
      throw new Error('External MikroTik transport is blocked in APP_ENV=test');
    }
    let response: Response;
    try {
      response = await fetcher(`${baseUrl}${resource}`, {
        method: 'POST', redirect: 'error',
        headers: { Authorization: authorization, 'Content-Type': 'application/json' },
        body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs)
      });
    } catch { throw new Error('MikroTik revocation transport failed or timed out'); }
    if (!response.ok) throw new Error(`MikroTik revocation request failed: HTTP ${response.status}`);
    return response;
  }

  async function list(kind: Kind): Promise<RouterEntry[]> {
    const field = kind === 'users' ? 'name' : 'user';
    const includeExpiry = kind === 'users' && options.includeExpiry === true;
    const response = await request(`${resources[kind]}/print`, {
      '.proplist': includeExpiry ? ['.id', field, 'comment'] : ['.id', field] });
    let payload: unknown;
    try { payload = await response.json(); } catch { throw new Error('Invalid MikroTik revocation response'); }
    if (!Array.isArray(payload)) throw new Error('Invalid MikroTik revocation list');
    const ids = new Set<string>();
    return payload.map((value: unknown) => {
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid MikroTik revocation entry');
      const item = value as Record<string, unknown>;
      const id = item['.id'];
      const username = item[field];
      if (typeof id !== 'string' || !/^\*[a-fA-F0-9]+$/.test(id) ||
          typeof username !== 'string' || !username.trim() || ids.has(id)) {
        throw new Error('Invalid MikroTik revocation identity');
      }
      ids.add(id);
      return { id, username, ...(includeExpiry ? { expiry: readRouterExpiry(item.comment) } : {}) };
    });
  }

  return {
    async snapshot(): Promise<RouterSnapshot> {
      const users = await list('users');
      const sessions = await list('sessions');
      const cookies = await list('cookies');
      return { users, sessions, cookies };
    },
    async remove(kind: Kind, expected: RouterEntry): Promise<void> {
      if (!Object.prototype.hasOwnProperty.call(resources, kind) ||
          typeof expected.id !== 'string' || !/^\*[a-fA-F0-9]+$/.test(expected.id) ||
          typeof expected.username !== 'string' || !expected.username.trim() ||
          (kind === 'users' && expected.id === '*0')) {
        throw new Error('Invalid or protected router removal target');
      }
      const current = (await list(kind)).find((entry) => entry.id === expected.id);
      if (!current) return;
      if (current.username !== expected.username) throw new Error('Router removal identity changed');
      await request(`${resources[kind]}/remove`, { '.id': current.id });
    }
  };
}
