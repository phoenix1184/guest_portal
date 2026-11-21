import { createHash } from 'node:crypto';
import { compareRouterState } from './admin-prod-src-router-reconciliation.js';
import type { RouterSnapshot } from './admin-prod-src-guest-revocation.js';

export type MaintenanceAction = 'adopt_router' | 'restore_router' | 'delete_database';
export type MaintenanceDevice = Readonly<{
  id: number; username: string | null; routerId: string | null;
  expectedPresent: boolean; profile: string | null; credentialsAvailable: boolean;
}>;
export type MaintenanceDatabaseState = Readonly<{
  registrationId: number; version: string; status: string;
  revoked: boolean; expiresAt: number | null;
  blockers: readonly string[]; devices: readonly MaintenanceDevice[];
}>;
export type MaintenanceEffect = Readonly<{
  deviceId: number; username: string; previousRouterId: string | null;
  routerId: string | null; profile: string | null; endsAt: number | null;
  effect: 'update_database_reference' | 'create_router_account';
}>;
export type MaintenancePlan = Readonly<{
  version: 1; action: MaintenanceAction; actor: string; registrationId: number;
  databaseVersion: string; createdAt: number; expiresAt: number;
  deviceIds: readonly number[]; effects: readonly MaintenanceEffect[];
  stateDigest: string; confirmationText: string; digest: string;
}>;

const id = (value: number): boolean => Number.isSafeInteger(value) && value > 0 && value <= 2147483647;
const hex = /^[a-f0-9]{64}$/;
const routerId = (value: string): boolean => /^\*[a-fA-F0-9]+$/.test(value) && !/^\*0+$/.test(value);
const text = (value: unknown, limit: number): value is string => typeof value === 'string' && !!value.trim() && value.length <= limit &&
  !Array.from(value).some(character => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127);
const hash = (value: unknown): string => createHash('sha256').update(JSON.stringify(value)).digest('hex');
function reject(code: string): never { throw new Error(code); }
const effectState = (effects: readonly MaintenanceEffect[]) => effects.map(effect => [
  effect.deviceId, effect.username, effect.previousRouterId, effect.routerId,
  effect.profile, effect.endsAt, effect.effect
]);
const seal = (plan: Omit<MaintenancePlan, 'digest'>): string => hash([
  plan.version, plan.action, plan.actor, plan.registrationId, plan.databaseVersion,
  plan.createdAt, plan.expiresAt, plan.deviceIds, effectState(plan.effects), plan.stateDigest, plan.confirmationText
]);

// Pure planning only. The caller must obtain database state and router evidence server-side.
// This module is not an authorization boundary: confirmation must load an actor-bound stored plan.
// Workers must lock and reload state before execution; no credentials enter a plan.
export function buildMaintenancePlan(input: {
  action: MaintenanceAction; actor: string; database: MaintenanceDatabaseState;
  snapshot: RouterSnapshot; checkedAt: number; now?: number;
}): MaintenancePlan {
  const { action, actor, database: db, snapshot, checkedAt } = input;
  const now = input.now ?? Date.now();
  if (!['adopt_router', 'restore_router', 'delete_database'].includes(action) || !text(actor, 256) || actor.startsWith('system:') ||
      !Number.isSafeInteger(now) || now < 0 || !Number.isSafeInteger(checkedAt) || checkedAt < 0 ||
      checkedAt > now || now - checkedAt >= 120000) reject('MAINTENANCE_EVIDENCE_INVALID');
  if (!db || !id(db.registrationId) || !hex.test(db.version) || !text(db.status, 64) || typeof db.revoked !== 'boolean' ||
      db.expiresAt !== null && (!Number.isSafeInteger(db.expiresAt) || db.expiresAt < 0) ||
      !Array.isArray(db.blockers) || !Array.isArray(db.devices) || db.devices.length > 1000) reject('MAINTENANCE_DATABASE_INVALID');
  if (db.blockers.length) reject('MAINTENANCE_OPERATION_IN_PROGRESS');
  if (action !== 'delete_database' && (db.revoked || db.status !== 'verified' || db.expiresAt === null || db.expiresAt <= now)) {
    reject('MAINTENANCE_ACCESS_NOT_ACTIVE');
  }
  const devices = [...db.devices].sort((a, b) => a.id - b.id);
  const ids = new Set<number>(), names = new Set<string>();
  for (const device of devices) {
    if (!device || !id(device.id) || ids.has(device.id) || typeof device.expectedPresent !== 'boolean' ||
        typeof device.credentialsAvailable !== 'boolean' || device.profile !== null && !text(device.profile, 128) ||
        device.routerId !== null && !routerId(device.routerId)) reject('MAINTENANCE_DEVICE_INVALID');
    ids.add(device.id);
    if (device.username === null) {
      if (device.routerId !== null || device.expectedPresent) reject('MAINTENANCE_DEVICE_INVALID');
      continue;
    }
    const owner = /^guest-([1-9][0-9]*)-([1-9][0-9]*)-[a-f0-9]{8}$/.exec(device.username);
    if (!owner || Number(owner[1]) !== db.registrationId || Number(owner[2]) !== device.id || names.has(device.username)) reject('MAINTENANCE_IDENTITY_CONFLICT');
    names.add(device.username);
  }
  const report = compareRouterState(devices.filter(device => device.username !== null).map(device => ({
    registrationId: db.registrationId, deviceId: device.id, username: device.username!,
    userId: device.routerId, expectedPresence: device.expectedPresent ? 'present' as const : 'absent' as const
  })), snapshot);
  const hard = new Set(['invalid_database_reference', 'conflicting_database_reference', 'duplicate_router_username', 'protected_router_user']);
  if (report.rows.some(row => row.issues.some(issue => hard.has(issue)))) reject('MAINTENANCE_IDENTITY_CONFLICT');
  const effects: MaintenanceEffect[] = [];
  if (action !== 'delete_database') for (const device of devices) {
    if (!device.expectedPresent || device.username === null) continue;
    const row = report.rows.find(value => value.reference.deviceId === device.id && value.reference.username === device.username);
    if (!row) reject('MAINTENANCE_IDENTITY_CONFLICT');
    if (action === 'adopt_router') {
      if (row.users.length !== 1) reject('MAINTENANCE_ROUTER_ACCOUNT_NOT_UNIQUE');
      if (device.routerId !== row.users[0].id) effects.push({ deviceId: device.id, username: device.username,
        previousRouterId: device.routerId, routerId: row.users[0].id, profile: null, endsAt: null, effect: 'update_database_reference' });
    } else {
      if (row.users.length) continue;
      if (row.sessions.length || row.cookies.length) reject('MAINTENANCE_DYNAMIC_STATE_REQUIRES_REVIEW');
      if (!device.credentialsAvailable || device.profile === null) reject('MAINTENANCE_CREDENTIALS_UNAVAILABLE');
      effects.push({ deviceId: device.id, username: device.username, previousRouterId: device.routerId,
        routerId: null, profile: device.profile, endsAt: db.expiresAt, effect: 'create_router_account' });
    }
  }
  if (action !== 'delete_database' && effects.length === 0) reject('MAINTENANCE_NOTHING_TO_DO');
  const routerState: RouterSnapshot = { users: [], sessions: [], cookies: [] };
  for (const kind of ['users', 'sessions', 'cookies'] as const) routerState[kind] = snapshot[kind]
    .filter(entry => /^guest-[1-9][0-9]*-[1-9][0-9]*-[a-f0-9]{8}$/.test(entry.username) && entry.username.split('-')[1] === String(db.registrationId))
    .map(entry => ({ id: entry.id, username: entry.username })).sort((a, b) => a.id.localeCompare(b.id) || a.username.localeCompare(b.username));
  const stateDigest = hash([db.registrationId, db.version, db.status, db.revoked, db.expiresAt,
    devices.map(device => [device.id, device.username, device.routerId, device.expectedPresent, device.profile, device.credentialsAvailable]), routerState]);
  const confirmationText = action === 'delete_database'
    ? 'Registrierung #' + db.registrationId + ' mit ' + devices.length + ' Gerät(en) nur aus der Datenbank löschen? Routerzugänge bleiben bestehen. Die automatische Ablaufbereinigung über diese Registrierung entfällt.'
    : action === 'adopt_router'
      ? effects.length + ' geprüfte Router-ID(s) für Registrierung #' + db.registrationId + ' in der Datenbank übernehmen? Der Router bleibt unverändert.'
      : effects.length + ' fehlende Routerkonten für Registrierung #' + db.registrationId + ' aus den gespeicherten Zugangsdaten wiederherstellen? Die bisherige Ablaufzeit bleibt bestehen.';
  const body: Omit<MaintenancePlan, 'digest'> = {
    version: 1, action, actor, registrationId: db.registrationId, databaseVersion: db.version,
    createdAt: now, expiresAt: Math.min(checkedAt + 120000, action === 'delete_database' ? checkedAt + 120000 : db.expiresAt!),
    deviceIds: Object.freeze(devices.map(device => device.id)), effects: Object.freeze(effects.map(effect => Object.freeze(effect))),
    stateDigest, confirmationText
  };
  return Object.freeze({ ...body, digest: seal(body) });
}

// Only compare a persisted approved plan with a freshly rebuilt server-side plan.
// This never executes, authorizes a caller by itself, or bypasses the existing deletion proof.
export function assertMaintenancePlanCurrent(approved: MaintenancePlan, fresh: MaintenancePlan, actor: string, now = Date.now()): void {
  if (!Number.isSafeInteger(now) || !approved || !fresh || approved.version !== 1 || fresh.version !== 1 ||
      approved.actor !== actor || fresh.actor !== actor || approved.createdAt > now || approved.expiresAt <= now ||
      fresh.createdAt > now || fresh.expiresAt <= now || now - fresh.createdAt > 30000 ||
      !hex.test(approved.digest) || !hex.test(fresh.digest) || seal(approved) !== approved.digest || seal(fresh) !== fresh.digest ||
      approved.action !== fresh.action || approved.registrationId !== fresh.registrationId ||
      approved.databaseVersion !== fresh.databaseVersion || approved.stateDigest !== fresh.stateDigest ||
      approved.confirmationText !== fresh.confirmationText || JSON.stringify(effectState(approved.effects)) !== JSON.stringify(effectState(fresh.effects)) ||
      JSON.stringify(approved.deviceIds) !== JSON.stringify(fresh.deviceIds)) reject('MAINTENANCE_PLAN_CHANGED');
}
