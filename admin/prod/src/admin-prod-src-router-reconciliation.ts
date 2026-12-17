import type { RouterEntry, RouterSnapshot } from './admin-prod-src-guest-revocation.js';

export type StoredRouterReference = {
  registrationId: number;
  deviceId: number;
  username: string;
  userId: string | null;
  expectedPresence?: 'present' | 'absent';
};
export type RouterReconciliationIssue =
  | 'invalid_database_reference' | 'conflicting_database_reference'
  | 'router_user_missing' | 'stored_id_missing' | 'router_id_changed'
  | 'stored_id_reassigned' | 'duplicate_router_username'
  | 'protected_router_user' | 'dynamic_state_without_user' | 'database_reference_missing'
  | 'unexpected_router_presence';

const kinds = ['users', 'sessions', 'cookies'] as const;
const routerId = /^\*[a-fA-F0-9]+$/;
const managedName = /^guest-([1-9][0-9]*)-([1-9][0-9]*)-[a-f0-9]{8}$/;
const positiveId = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
const copyEntry = (entry: RouterEntry): RouterEntry => ({ id: entry.id, username: entry.username });
const protectedId = (value: string | null): boolean => value !== null && /^\*0+$/.test(value);

function managedIdentity(name: string): { registrationId: number; deviceId: number } | null {
  const match = managedName.exec(name);
  if (!match) return null;
  const registrationId = Number(match[1]), deviceId = Number(match[2]);
  return positiveId(registrationId) && positiveId(deviceId) ? { registrationId, deviceId } : null;
}
function indexByName(entries: readonly RouterEntry[]): Map<string, RouterEntry[]> {
  const index = new Map<string, RouterEntry[]>();
  for (const entry of entries) {
    const matches = index.get(entry.username) ?? [];
    matches.push(entry); index.set(entry.username, matches);
  }
  return index;
}

// Pure observation only. A report is never deletion authorization; failed reads must remain unknown.
export function compareRouterState(references: readonly StoredRouterReference[], snapshot: RouterSnapshot) {
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot) ||
      kinds.some(kind => !Array.isArray(snapshot[kind]) || snapshot[kind].length > 10000)) {
    throw new Error('ROUTER_SNAPSHOT_INVALID');
  }
  for (const kind of kinds) {
    const ids = new Set<string>();
    for (const entry of snapshot[kind]) {
      if (!entry || typeof entry !== 'object' || typeof entry.id !== 'string' || !routerId.test(entry.id) ||
          typeof entry.username !== 'string' || !entry.username.trim() || entry.username.length > 160 ||
          /[\u0000-\u001f\u007f]/u.test(entry.username) || ids.has(entry.id)) throw new Error('ROUTER_SNAPSHOT_INVALID');
      ids.add(entry.id);
    }
  }
  if (!Array.isArray(references) || references.length > 10000 || references.some(ref =>
    !ref || typeof ref !== 'object' || !positiveId(ref.registrationId) || !positiveId(ref.deviceId) ||
    typeof ref.username !== 'string' || !ref.username.trim() || ref.username.length > 160 ||
    /[\u0000-\u001f\u007f]/u.test(ref.username) ||
    (ref.expectedPresence !== undefined && ref.expectedPresence !== 'present' && ref.expectedPresence !== 'absent') ||
    (ref.userId !== null && (typeof ref.userId !== 'string' || !routerId.test(ref.userId))))) {
    throw new Error('DATABASE_REFERENCES_INVALID');
  }
  const unique = new Map<string, StoredRouterReference>();
  for (const ref of references) {
    const value: StoredRouterReference = { registrationId: ref.registrationId, deviceId: ref.deviceId,
      username: ref.username, userId: ref.userId,
      ...(ref.expectedPresence === 'absent' ? { expectedPresence: 'absent' as const } : {}) };
    unique.set(JSON.stringify(value), value);
  }
  const stored = [...unique.values()], expectedNames = new Set(stored.map(ref => ref.username));
  const owners = new Map<string, number>();
  for (const ref of stored) owners.set(ref.username, (owners.get(ref.username) ?? 0) + 1);
  const users = indexByName(snapshot.users), sessions = indexByName(snapshot.sessions), cookies = indexByName(snapshot.cookies);
  const usersById = new Map(snapshot.users.map(entry => [entry.id, entry] as const));
  const rows = stored.map(ref => {
    const currentUsers = users.get(ref.username) ?? [], currentSessions = sessions.get(ref.username) ?? [], currentCookies = cookies.get(ref.username) ?? [];
    const identity = managedIdentity(ref.username), idOwner = ref.userId === null ? undefined : usersById.get(ref.userId);
    const conflictingIdOwner = idOwner && idOwner.username !== ref.username ? copyEntry(idOwner) : null;
    const expectsPresence = ref.expectedPresence !== 'absent';
    const hasOwnedState = currentUsers.length + currentSessions.length + currentCookies.length > 0;
    const issues: RouterReconciliationIssue[] = [];
    if (!identity || identity.registrationId !== ref.registrationId || identity.deviceId !== ref.deviceId) issues.push('invalid_database_reference');
    if ((owners.get(ref.username) ?? 0) > 1) issues.push('conflicting_database_reference');
    if (expectsPresence && currentUsers.length === 0) issues.push('router_user_missing');
    if (!expectsPresence && hasOwnedState) issues.push('unexpected_router_presence');
    if (currentUsers.length > 1) issues.push('duplicate_router_username');
    if (expectsPresence && ref.userId === null) issues.push('stored_id_missing');
    if (ref.userId !== null && currentUsers.some(entry => entry.id !== ref.userId)) issues.push('router_id_changed');
    if ((expectsPresence || hasOwnedState) && conflictingIdOwner) issues.push('stored_id_reassigned');
    if ((expectsPresence && protectedId(ref.userId)) || currentUsers.some(entry => protectedId(entry.id))) issues.push('protected_router_user');
    if (!currentUsers.length && (currentSessions.length || currentCookies.length)) issues.push('dynamic_state_without_user');
    return { reference: { ...ref }, issues, users: currentUsers.map(copyEntry), sessions: currentSessions.map(copyEntry),
      cookies: currentCookies.map(copyEntry), conflictingIdOwner };
  });
  const orphanNames = new Set<string>();
  for (const kind of kinds) for (const entry of snapshot[kind]) {
    if (managedIdentity(entry.username) && !expectedNames.has(entry.username)) orphanNames.add(entry.username);
  }
  const orphans = [...orphanNames].sort().map(username => {
    const currentUsers = users.get(username) ?? [], issues: RouterReconciliationIssue[] = ['database_reference_missing'];
    if (currentUsers.length > 1) issues.push('duplicate_router_username');
    if (currentUsers.some(entry => protectedId(entry.id))) issues.push('protected_router_user');
    return { username, issues, users: currentUsers.map(copyEntry), sessions: (sessions.get(username) ?? []).map(copyEntry),
      cookies: (cookies.get(username) ?? []).map(copyEntry) };
  });
  return { state: rows.some(row => row.issues.length > 0) || orphans.length > 0 ? 'differences' as const : 'aligned' as const,
    rows, orphans };
}
