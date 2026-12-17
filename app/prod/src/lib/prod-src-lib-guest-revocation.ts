import { compareRouterState } from './prod-src-lib-router-reconciliation.js';

export type RouterEntry = { id: string; username: string };
export type RouterSnapshot = { users: RouterEntry[]; sessions: RouterEntry[]; cookies: RouterEntry[] };
export type GuestRouterReference = { username: string; userId: string | null };
export type GuestRevocationTransport = {
  snapshot(): Promise<RouterSnapshot>;
  remove(kind: keyof RouterSnapshot, entry: RouterEntry): Promise<void>;
};

export async function revokeGuestRouterAccess(
  registrationId: number, references: GuestRouterReference[], transport: GuestRevocationTransport
): Promise<void> {
  const names = new Set<string>();
  if (!Number.isSafeInteger(registrationId) || registrationId < 1) throw new Error("INVALID_REFERENCE");
  for (const reference of references) {
    if (!new RegExp(`^guest-${registrationId}-[1-9][0-9]*-[a-f0-9]{8}$`).test(reference.username) ||
        reference.userId === "*0" ||
        (reference.userId !== null && !/^\*[a-fA-F0-9]+$/.test(reference.userId)) ||
        names.has(reference.username)) throw new Error("INVALID_REFERENCE");
    names.add(reference.username);
  }
  const read = async () => {
    const state = await transport.snapshot();
    for (const entries of Object.values(state)) {
      const ids = new Set<string>();
      for (const entry of entries) {
        if (!/^\*[a-fA-F0-9]+$/.test(entry.id) || !entry.username.trim() || ids.has(entry.id)) {
          throw new Error("INVALID_ROUTER_STATE");
        }
        ids.add(entry.id);
      }
    }
    return state;
  };
  const initial = await read();
  const belongsToGuest = new RegExp(`^guest-${registrationId}-[1-9][0-9]*-[a-f0-9]{8}$`);
  if (Object.values(initial).some(entries =>
    entries.some(entry => belongsToGuest.test(entry.username) && !names.has(entry.username)))) {
    // Never silently leave an orphan router account behind and then delete its DB owner.
    throw new Error("UNKNOWN_ROUTER_REFERENCE");
  }
  for (const reference of references) {
    const matches = initial.users.filter(entry => entry.username === reference.username);
    if (matches.length > 1 || matches.some(entry => entry.id === "*0" ||
        (reference.userId !== null && entry.id !== reference.userId)) ||
        (reference.userId && initial.users.some(entry =>
          entry.id === reference.userId && entry.username !== reference.username))) {
      throw new Error("ROUTER_IDENTITY_MISMATCH");
    }
  }
  for (const kind of ["users", "sessions", "cookies"] as const) {
    const state = await read();
    for (const entry of state[kind].filter(candidate => names.has(candidate.username))) {
      if (kind === "users" && (entry.id === "*0" || references.some(reference =>
        reference.username === entry.username && reference.userId !== null && reference.userId !== entry.id))) {
        throw new Error("ROUTER_IDENTITY_MISMATCH");
      }
      try {
        await transport.remove(kind, entry);
      } catch {
        const after = await read();
        if (after[kind].some(candidate => candidate.id === entry.id || candidate.username === entry.username)) {
          throw new Error("ROUTER_REMOVAL_INCOMPLETE");
        }
      }
    }
  }
  const final = await read();
  if (Object.values(final).some(entries => entries.some(entry =>
    names.has(entry.username) || belongsToGuest.test(entry.username)))) {
    throw new Error("ROUTER_STATE_REMAINS");
  }
}

// Internal recovery primitive: caller already owns the registration and has a bound approval.
// approvedSnapshot contains the freshly previewed entries, never historical database IDs.
// Keep the ordinary revocation policy unchanged; constrain this explicit recovery capability.
export async function revokeGuestRouterAccessAuthoritatively(
  registrationId: number, approvedSnapshot: RouterSnapshot, transport: GuestRevocationTransport
): Promise<{ routerVerifiedAt: string; targetsConfirmedAbsent: number }> {
  if (!Number.isSafeInteger(registrationId) || registrationId < 1 || registrationId > 2147483647) {
    throw new Error('INVALID_REFERENCE');
  }
  compareRouterState([], approvedSnapshot);
  const kinds = ['users', 'sessions', 'cookies'] as const;
  const owned = new RegExp(`^guest-${registrationId}-([1-9][0-9]*)-[a-f0-9]{8}$`);
  const approved: RouterSnapshot = { users: [], sessions: [], cookies: [] };
  const names = new Set<string>();
  let targetsConfirmedAbsent = 0;
  for (const kind of kinds) for (const entry of approvedSnapshot[kind]) {
    const match = owned.exec(entry.username);
    if (!match || !Number.isSafeInteger(Number(match[1])) || Number(match[1]) > 2147483647 ||
        /^\*0+$/.test(entry.id) || ++targetsConfirmedAbsent > 100) throw new Error('INVALID_REFERENCE');
    approved[kind].push({ id: entry.id, username: entry.username });
    names.add(entry.username);
  }
  if ([...names].some(name => approved.users.filter(entry => entry.username === name).length > 1)) {
    throw new Error('ROUTER_IDENTITY_MISMATCH');
  }
  const references: GuestRouterReference[] = [...names].map(username => ({
    username, userId: approved.users.find(entry => entry.username === username)?.id ?? null
  }));
  const checked: GuestRevocationTransport = {
    async snapshot() {
      const current = await transport.snapshot();
      compareRouterState([], current);
      for (const kind of kinds) {
        for (const entry of current[kind]) {
          if (owned.test(entry.username) && !approved[kind].some(expected =>
              expected.id === entry.id && expected.username === entry.username)) {
            throw new Error('AUTHORITATIVE_DELETION_PLAN_CHANGED');
          }
          if (approved[kind].some(expected => expected.id === entry.id && expected.username !== entry.username)) {
            throw new Error('ROUTER_IDENTITY_MISMATCH');
          }
        }
      }
      return current;
    },
    async remove(kind, entry) {
      if (!kinds.includes(kind) || !approved[kind].some(expected =>
          expected.id === entry.id && expected.username === entry.username)) throw new Error('INVALID_REFERENCE');
      await transport.remove(kind, entry);
    }
  };
  await revokeGuestRouterAccess(registrationId, references, checked);
  return { routerVerifiedAt: new Date().toISOString(), targetsConfirmedAbsent };
}
