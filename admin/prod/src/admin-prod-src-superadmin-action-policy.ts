export type SuperadminRecoveryAction = 'import_router' | 'restore_router' | 'delete_database' | 'delete_router' | 'delete_both';
export type ConfirmedPresence = 'present' | 'absent' | 'unknown';
export type RecoveryPresence = Readonly<{ database: ConfirmedPresence; router: ConfirmedPresence }>;

const none: readonly SuperadminRecoveryAction[] = Object.freeze([]);
const routerOnly: readonly SuperadminRecoveryAction[] = Object.freeze(['import_router', 'delete_router']);
const databaseOnly: readonly SuperadminRecoveryAction[] = Object.freeze(['restore_router', 'delete_database']);
const both: readonly SuperadminRecoveryAction[] = Object.freeze(['delete_database', 'delete_router', 'delete_both']);

// Presence must come from server-side inventory, not an operation's historic status.
// This policy selects applicable actions; it does not authorize or execute them.
// import_router creates missing DB data; existing adopt_router only repairs references.
export function superadminRecoveryActions(presence: RecoveryPresence): readonly SuperadminRecoveryAction[] {
  if (!presence || !['present', 'absent', 'unknown'].includes(presence.database) ||
      !['present', 'absent', 'unknown'].includes(presence.router)) {
    throw new Error('SUPERADMIN_PRESENCE_INVALID');
  }
  if (presence.database === 'unknown' || presence.router === 'unknown') return none;
  if (presence.database === 'present') return presence.router === 'present' ? both : databaseOnly;
  return presence.router === 'present' ? routerOnly : none;
}
