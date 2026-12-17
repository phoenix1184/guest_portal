import { request as httpRequest, type ClientRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { rootCertificates } from 'node:tls';
import type { AdminMikrotikSettings } from './admin-prod-src-mikrotik-settings.js';
import type { GuestRevocationTransport } from './admin-prod-src-guest-revocation.js';
import { createGuestRevocationTransport } from './admin-prod-src-guest-revocation-mikrotik.js';

// Explicit construction only: no ENV/file reads or network activity on import or construction.
// Exposes snapshot only; the private transport also rejects every non-print request.
export function createRouterLiveReader(settings: AdminMikrotikSettings, options: {
  allowLoopbackTestTransport?: boolean;
} = {}): Readonly<Pick<GuestRevocationTransport, 'snapshot'>> {
  const { ssl, allowSelfSigned, tlsInsecure, caFile, caPem, timeoutMs } = settings;
  const endpoint = new URL(settings.baseUrl);
  if ([ssl, allowSelfSigned, tlsInsecure].some(value => typeof value !== 'boolean') ||
      endpoint.protocol !== (ssl ? 'https:' : 'http:') || endpoint.username || endpoint.password ||
      endpoint.search || endpoint.hash || endpoint.pathname.replace(/\/+$/, '') !== '/rest' ||
      !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 15000 ||
      (!ssl && (allowSelfSigned || tlsInsecure || caFile || caPem)) ||
      (tlsInsecure && (allowSelfSigned || caFile || caPem)) ||
      allowSelfSigned !== Boolean(caFile) || allowSelfSigned !== Boolean(caPem)) {
    throw new Error('ADMIN_MIKROTIK_READER_CONFIGURATION_INVALID');
  }
  if (options.allowLoopbackTestTransport === true &&
      !['127.0.0.1', '[::1]'].includes(endpoint.hostname)) {
    throw new Error('ADMIN_MIKROTIK_TEST_TARGET_INVALID');
  }
  const baseUrl = endpoint.toString().replace(/\/+$/, '');
  const allowed = new Map<string, string>();
  for (const [resource, field] of [['user', 'name'], ['active', 'user'], ['cookie', 'user']]) {
    allowed.set(`${baseUrl}/ip/hotspot/${resource}/print`, JSON.stringify({
      '.proplist': resource === 'user' ? ['.id', field, 'comment'] : ['.id', field] }));
  }
  const ca = caPem ? [...rootCertificates, caPem] : undefined;
  async function fetcher(url: string, init: RequestInit): Promise<Response> {
    const body = init.body;
    if (init.method !== 'POST' || init.redirect !== 'error' || typeof body !== 'string' || allowed.get(url) !== body) {
      throw new Error('ADMIN_MIKROTIK_READ_NOT_ALLOWED');
    }
    const signal = init.signal;
    const headers = Object.fromEntries(new Headers(init.headers));
    return await new Promise<Response>((resolve, reject) => {
      let request: ClientRequest | undefined;
      let settled = false;
      const fail = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', fail);
        request?.destroy();
        reject(new Error('ADMIN_MIKROTIK_READ_FAILED'));
      };
      // Absolute deadline includes DNS, connection, TLS handshake and the entire response body.
      const timer = setTimeout(fail, timeoutMs);
      try {
        if (signal?.aborted) { fail(); return; }
        const send = ssl ? httpsRequest : httpRequest;
        request = send(url, { method: 'POST', headers, agent: false,
          ...(ssl ? { rejectUnauthorized: !tlsInsecure, ca } : {}) }, response => {
          response.on('error', fail);
          response.on('aborted', fail);
          if (response.statusCode !== 200 ||
              (response.headers['content-encoding'] && response.headers['content-encoding'] !== 'identity')) {
            response.destroy(); fail(); return;
          }
          const chunks: Buffer[] = [];
          let size = 0;
          response.on('data', (chunk: Buffer) => {
            if (settled) return;
            size += chunk.length;
            if (size > 2097152) { response.destroy(); fail(); return; }
            chunks.push(chunk);
          });
          response.on('end', () => {
            if (settled) return;
            try {
              if (!response.complete) { fail(); return; }
              const result = new Response(Buffer.concat(chunks).toString('utf8'), { status: 200 });
              settled = true;
              clearTimeout(timer);
              signal?.removeEventListener('abort', fail);
              resolve(result);
            } catch { fail(); }
          });
          response.on('close', () => { if (!response.complete) fail(); });
        });
        request.on('error', fail);
        signal?.addEventListener('abort', fail, { once: true });
        if (signal?.aborted) fail();
        if (!settled) request.end(body);
      } catch { fail(); }
    });
  }
  const transport = createGuestRevocationTransport({ ...settings, baseUrl }, {
    fetcher, allowTestTransport: options.allowLoopbackTestTransport === true, includeExpiry: true
  });
  return Object.freeze({ snapshot: () => transport.snapshot() });
}
