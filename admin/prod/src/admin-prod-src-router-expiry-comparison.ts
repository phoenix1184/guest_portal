export type RouterExpiry = Readonly<{ state: 'valid' | 'missing' | 'invalid'; expiresAt: string | null }>;
const canonical = (value: unknown): value is string => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value) && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value;
export function readRouterExpiry(comment: unknown): RouterExpiry {
  if (comment === undefined || comment === '') return { state: 'missing', expiresAt: null };
  if (typeof comment !== 'string' || comment.length > 4096 || /[\x00-\x1f\x7f]/.test(comment)) return { state: 'invalid', expiresAt: null };
  const count = (comment.match(/gp-expiry-/g) ?? []).length;
  if (count === 0) return { state: 'missing', expiresAt: null };
  const markers = comment.split(' | ').filter(part => part.startsWith('gp-expiry-v1='));
  const value = markers[0]?.slice('gp-expiry-v1='.length);
  return count === 1 && markers.length === 1 && canonical(value) ? { state: 'valid', expiresAt: value } : { state: 'invalid', expiresAt: null };
}
export function compareRouterExpiry(database: unknown, router: RouterExpiry) {
  const db = database instanceof Date ? (Number.isFinite(database.getTime()) ? database.toISOString() : '') : database;
  const databaseEndsAt = canonical(db) ? db : null;
  const routerEndsAt = router.state === 'valid' && canonical(router.expiresAt) ? router.expiresAt : null;
  const state = database == null ? 'database_missing' : databaseEndsAt === null ? 'database_invalid' : router.state === 'missing' ? 'marker_missing' : routerEndsAt === null ? 'marker_invalid' : databaseEndsAt.slice(0, 16) === routerEndsAt.slice(0, 16) ? 'matched' : 'different';
  return { state, databaseEndsAt, routerEndsAt } as const;
}
