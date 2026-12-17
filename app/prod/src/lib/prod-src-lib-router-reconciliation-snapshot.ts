import { MikroTikClient, type MikroTikClientConfig } from './prod-src-lib-mikrotik-client.js';
import { readMikrotikTlsConfig, validateMikrotikBaseUrl } from './prod-src-lib-mikrotik-tls-config.js';
import { createMikrotikFetch, type MikroTikFetch } from './prod-src-lib-mikrotik-tls-transport.js';
import type { RouterSnapshot } from './prod-src-lib-guest-revocation.js';

// Reuses the portal's credentials, client and TLS transport; exposes no removal capability.
// Explicit construction validates configuration/CA files, but starts no requests or polling.
export function createRouterReconciliationSnapshot(config: MikroTikClientConfig, options: {
  fetcher?: MikroTikFetch;
  allowTestTransport?: boolean;
} = {}) {
  if ((options.fetcher !== undefined || options.allowTestTransport === true) &&
      (process.env.APP_ENV?.trim() !== 'test' || options.allowTestTransport !== true ||
       !options.fetcher || options.fetcher === fetch)) {
    throw new Error('ROUTER_SNAPSHOT_TEST_TRANSPORT_INVALID');
  }
  const tls = readMikrotikTlsConfig(config.baseUrl);
  const baseUrl = validateMikrotikBaseUrl(config.baseUrl, tls.ssl).toString().replace(/\/+$/, '');
  const timeoutMs = config.timeoutMs ?? 15000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 15000) {
    throw new Error('ROUTER_SNAPSHOT_TIMEOUT_INVALID');
  }
  const clientConfig = { ...config, baseUrl, timeoutMs };
  const routerFetch = createMikrotikFetch(baseUrl, tls, options.fetcher ?? fetch);
  const allowed = new Map<string, string>();
  for (const [resource, field] of [['user','name'], ['active','user'], ['cookie','user']] as const) {
    allowed.set(baseUrl + '/ip/hotspot/' + resource + '/print', JSON.stringify({
      '.proplist': resource === 'user' ? ['.id', field, 'comment'] : ['.id', field] }));
  }
  const transportWarning = !tls.ssl ? 'HTTP_UNENCRYPTED' as const : tls.tlsInsecure ? 'TLS_INSECURE' as const : null;
  return Object.freeze({
    transportWarning,
    async snapshot(jobSignal: AbortSignal): Promise<RouterSnapshot> {
      if (jobSignal.aborted) throw new Error('WORKER_TIMEOUT');
      try {
        // The existing client has its own per-request abort controller. Merge it with the
        // job cancellation and a body-inclusive deadline before entering the real TLS transport.
        const fetcher: MikroTikFetch = async (input, init = {}) => {
          const target = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
          if (init.method !== 'POST' || typeof init.body !== 'string' || allowed.get(target) !== init.body) {
            throw new Error('ROUTER_SNAPSHOT_REQUEST_NOT_ALLOWED');
          }
          if (jobSignal.aborted) throw new Error('WORKER_TIMEOUT');
          const signals = [jobSignal, AbortSignal.timeout(timeoutMs)];
          if (init.signal) signals.push(init.signal);
          return routerFetch(target, { ...init, redirect: 'error', signal: AbortSignal.any(signals) });
        };
        const client = new MikroTikClient(clientConfig, fetcher, {
          allowTestTransport: options.allowTestTransport === true
        });
        const readSnapshot = client.guestRevocationTransport({ includeExpiry: true }).snapshot;
        const result = await readSnapshot();
        if (jobSignal.aborted) throw new Error('WORKER_TIMEOUT');
        for (const kind of ['users','sessions','cookies'] as const) {
          if (!Array.isArray(result[kind]) || result[kind].length > 10000) {
            throw new Error('ROUTER_SNAPSHOT_INVALID');
          }
        }
        return result;
      } catch {
        if (jobSignal.aborted) throw new Error('WORKER_TIMEOUT');
        throw new Error('ROUTER_UNAVAILABLE');
      }
    }
  });
}
