import { request as httpsRequest } from 'node:https';
import { rootCertificates } from 'node:tls';
import { validateMikrotikBaseUrl, mikrotikTlsWarning, type MikroTikTlsConfig } from './prod-src-lib-mikrotik-tls-config.js';

export type MikroTikFetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
const emittedWarnings = new Set<string>();
const maximumResponseBytes = 1048576;

async function bufferResponse(response: Response, signal: AbortSignal): Promise<Response> {
  const reader = response.body?.getReader();
  const cancel = () => { void reader?.cancel().catch(() => undefined); };
  signal.addEventListener('abort', cancel, { once: true });
  try {
    signal.throwIfAborted();
    const chunks: Uint8Array[] = [];
    let size = 0;
    if (reader) {
      while (true) {
        const { done, value } = await reader.read();
        signal.throwIfAborted();
        if (done) break;
        size += value.byteLength;
        if (size > maximumResponseBytes) throw new Error('MikroTik response exceeds size limit');
        chunks.push(value.slice());
      }
    }
    const body = response.body === null || [204, 205, 304].includes(response.status)
      ? null : new Uint8Array(Buffer.concat(chunks, size));
    return new Response(body, { status: response.status, statusText: response.statusText, headers: response.headers });
  } catch (error) {
    cancel();
    throw error;
  } finally {
    signal.removeEventListener('abort', cancel);
    reader?.releaseLock();
  }
}

export function createMikrotikFetch(
  baseUrl: string, settings: MikroTikTlsConfig, fallback: MikroTikFetch = fetch
): MikroTikFetch {
  const base = validateMikrotikBaseUrl(baseUrl, settings.ssl);
  if ((!settings.ssl && (settings.tlsInsecure || settings.allowSelfSigned || settings.caFile || settings.caPem)) ||
      (settings.tlsInsecure && (settings.allowSelfSigned || settings.caFile || settings.caPem)) ||
      (settings.allowSelfSigned !== Boolean(settings.caFile && settings.caPem))) {
    throw new Error('Inconsistent MikroTik TLS transport settings');
  }
  const ssl = settings.ssl;
  const rejectUnauthorized = !settings.tlsInsecure;
  const ca = settings.caPem ? [...rootCertificates, settings.caPem] : undefined;
  const expectedOrigin = base.origin;
  const pathPrefix = base.pathname.replace(/\/+$/, '') + '/';
  const warning = mikrotikTlsWarning(settings);
  if (warning && !emittedWarnings.has(warning)) {
    emittedWarnings.add(warning);
    process.emitWarning(warning, { code: settings.tlsInsecure ? 'MIKROTIK_TLS_INSECURE' : 'MIKROTIK_HTTP' });
  }
  return async (input, init = {}) => {
    const target = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
    if (target.origin !== expectedOrigin || target.username || target.password || target.search ||
        target.hash || !target.pathname.startsWith(pathPrefix)) {
      throw new Error('MikroTik transport target differs from configured REST endpoint');
    }
    if (init.body !== undefined && init.body !== null && typeof init.body !== 'string') {
      throw new Error('MikroTik transport supports JSON string bodies only');
    }
    if (!ssl || fallback !== fetch) {
      const signal = init.signal ?? AbortSignal.timeout(15000);
      const response = await fallback(target.href, { ...init, redirect: 'error', signal });
      if (response.redirected || response.status >= 300 && response.status < 400) {
        void response.body?.cancel().catch(() => undefined);
        throw new Error('MikroTik redirects are not allowed');
      }
      return bufferResponse(response, signal);
    }
    const headers = Object.fromEntries(new Headers(init.headers).entries());
    return new Promise<Response>((resolve, reject) => {
      const request = httpsRequest(target, {
        method: init.method ?? 'GET', headers, agent: false,
        rejectUnauthorized, minVersion: 'TLSv1.2',
        ...(ca === undefined ? {} : { ca }),
        signal: init.signal ?? AbortSignal.timeout(15000)
      }, response => {
        const status = response.statusCode ?? 502;
        if (status >= 300 && status < 400) {
          response.resume();
          request.destroy(new Error('MikroTik redirects are not allowed'));
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        response.on('data', (chunk: Buffer) => {
          size += chunk.length;
          if (size > maximumResponseBytes) {
            request.destroy(new Error('MikroTik response exceeds size limit'));
            return;
          }
          chunks.push(Buffer.from(chunk));
        });
        response.on('error', reject);
        response.on('aborted', () => reject(new Error('MikroTik response interrupted')));
        response.on('end', () => {
          try {
            if (size > maximumResponseBytes) throw new Error('MikroTik response exceeds size limit');
            const responseHeaders = new Headers();
            for (let index = 0; index < response.rawHeaders.length; index += 2) {
              responseHeaders.append(response.rawHeaders[index], response.rawHeaders[index + 1]);
            }
            const body = [204, 205, 304].includes(status) ? null : new Uint8Array(Buffer.concat(chunks));
            resolve(new Response(body, { status, headers: responseHeaders }));
          } catch (error) { reject(error); }
        });
      });
      request.on('error', reject);
      request.end(init.body ?? undefined);
    });
  };
}
