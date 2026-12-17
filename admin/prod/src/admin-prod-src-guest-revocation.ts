// Types of the router state shared by the admin router modules.
// The admin never removes router accounts itself; revocation runs only in the app workers
// (app/prod/src/lib/prod-src-lib-guest-revocation.ts).
import type { RouterExpiry } from './admin-prod-src-router-expiry-comparison.js';
export type RouterEntry = { id: string; username: string; expiry?: RouterExpiry };
export type RouterSnapshot = { users: RouterEntry[]; sessions: RouterEntry[]; cookies: RouterEntry[] };
export type GuestRouterReference = { username: string; userId: string | null };
export type GuestRevocationTransport = {
  snapshot(): Promise<RouterSnapshot>;
  remove(kind: keyof RouterSnapshot, entry: RouterEntry): Promise<void>;
};
