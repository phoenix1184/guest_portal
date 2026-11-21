import { isIP } from 'node:net';
import { budgetKey, type OtpBudget } from './prod-src-lib-otp-security-budget.js';

export function pairingBudgets(
  secret: string, sourceIp: string, mac: string, maximum: number, seconds: number
): OtpBudget[] {
  if (typeof sourceIp !== 'string' || isIP(sourceIp.trim()) === 0 ||
      typeof mac !== 'string' || !/^([0-9a-f]{2}:){5}[0-9a-f]{2}$/i.test(mac.trim()) ||
      !Number.isSafeInteger(maximum) || maximum < 1 || maximum > 2147483647 ||
      !Number.isSafeInteger(seconds) || seconds < 1 || seconds > 86400) {
    throw new Error('Invalid QR pairing budget');
  }
  const normalizedIp = sourceIp.trim().toLowerCase();
  const normalizedMac = mac.trim().toUpperCase();
  return [
    { key: budgetKey(secret, 'qr-pair-source-window', [normalizedIp]), maximum: Math.max(30, maximum), seconds },
    { key: budgetKey(secret, 'qr-pair-device-window', [normalizedMac]), maximum, seconds },
    { key: budgetKey(secret, 'qr-pair-global-minute', []), maximum: 120, seconds: 60, alert: 'QR-Kopplungen pro Minute' }
  ];
}
