import { readFileSync, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { X509Certificate } from 'node:crypto';

export type MikroTikTlsConfig = {
  ssl: boolean;
  allowSelfSigned: boolean;
  tlsInsecure: boolean;
  caFile: string;
  caPem?: string;
};

function booleanEnv(env: NodeJS.ProcessEnv, name: string, fallback: boolean): boolean {
  const raw = env[name];
  if (raw === undefined) return fallback;
  const value = raw.trim().toLowerCase();
  if (value === 'true') return true;
  if (value === 'false') return false;
  throw new Error(name + ' must be true or false');
}

export function validateMikrotikBaseUrl(baseUrl: string, ssl: boolean): URL {
  let url: URL;
  try { url = new URL(baseUrl); } catch { throw new Error('Invalid MIKROTIK_BASE_URL'); }
  if (url.protocol !== (ssl ? 'https:' : 'http:') || !url.hostname ||
      url.username || url.password || url.search || url.hash ||
      url.pathname.replace(/\/+$/, '') !== '/rest') {
    throw new Error('MIKROTIK_BASE_URL must match MIKROTIK_SSL and end with /rest without credentials, query or fragment');
  }
  return url;
}

export function readMikrotikTlsConfig(
  baseUrl: string, env: NodeJS.ProcessEnv = process.env
): MikroTikTlsConfig {
  const ssl = booleanEnv(env, 'MIKROTIK_SSL', true);
  const allowSelfSigned = booleanEnv(env, 'MIKROTIK_ALLOW_SELF_SIGNED', false);
  const tlsInsecure = booleanEnv(env, 'MIKROTIK_TLS_INSECURE', false);
  const caFile = env.MIKROTIK_CA_FILE?.trim() ?? '';
  validateMikrotikBaseUrl(baseUrl, ssl);
  if (!ssl && (allowSelfSigned || tlsInsecure || caFile)) {
    throw new Error('HTTP mode cannot use MikroTik TLS options');
  }
  if (tlsInsecure && (allowSelfSigned || caFile)) {
    throw new Error('MIKROTIK_TLS_INSECURE cannot be combined with self-signed trust or a CA file');
  }
  if (allowSelfSigned !== Boolean(caFile)) {
    throw new Error('MIKROTIK_ALLOW_SELF_SIGNED and MIKROTIK_CA_FILE must be configured together');
  }
  if (env.MIKROTIK_VERIFY_TLS !== undefined) {
    const legacyVerify = booleanEnv(env, 'MIKROTIK_VERIFY_TLS', true);
    if (ssl && legacyVerify === tlsInsecure) {
      throw new Error('MIKROTIK_VERIFY_TLS conflicts with MIKROTIK_TLS_INSECURE; remove the legacy variable');
    }
  }
  let caPem: string | undefined;
  if (caFile) {
    if (!isAbsolute(caFile)) throw new Error('MIKROTIK_CA_FILE must be an absolute path');
    try {
      const info = statSync(caFile);
      if (!info.isFile() || info.size < 1 || info.size > 262144) throw new Error('Invalid certificate file size');
      caPem = readFileSync(caFile, 'utf8');
      if (Buffer.byteLength(caPem, 'utf8') > 262144 || /PRIVATE KEY/.test(caPem)) throw new Error('Invalid certificate file');
      const certificates = caPem.match(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g);
      if (!certificates?.length) throw new Error('No PEM certificates');
      if (caPem.replace(/-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g, '').trim()) {
        throw new Error('Unexpected PEM content');
      }
      for (const certificate of certificates) new X509Certificate(certificate);
    } catch {
      throw new Error('MIKROTIK_CA_FILE must be a readable PEM certificate bundle without private keys');
    }
  }
  return { ssl, allowSelfSigned, tlsInsecure, caFile, ...(caPem === undefined ? {} : { caPem }) };
}

export function mikrotikTlsWarning(settings: MikroTikTlsConfig): string | null {
  if (!settings.ssl) return 'MikroTik API uses HTTP: router credentials and requests are not transport-encrypted.';
  if (settings.tlsInsecure) return 'MIKROTIK_TLS_INSECURE=true: MikroTik HTTPS server identity and certificate validity are NOT verified.';
  return null;
}
