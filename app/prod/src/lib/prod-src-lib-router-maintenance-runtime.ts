import type { Pool } from 'pg';
import type { RouterSnapshot } from './prod-src-lib-guest-revocation.js';
import { createRouterMaintenanceWorker } from './prod-src-lib-router-maintenance-worker.js';
import { createRouterReferenceAdoption } from './prod-src-lib-router-reference-adoption.js';
import { createRouterAccessRestoration } from './prod-src-lib-router-access-restoration.js';
import { createDatabaseOnlyGuestDeletion } from './prod-src-lib-database-only-guest-deletion.js';
import { createRouterMaintenanceTransport } from './prod-src-lib-router-maintenance-transport.js';
import type { MikroTikClientConfig } from './prod-src-lib-mikrotik-client.js';

type RestorationOptions = Parameters<typeof createRouterAccessRestoration>[0];
type WorkerOptions = Parameters<typeof createRouterMaintenanceWorker>[0];

// Internal composition only. No HTTP input, pool creation, router IO or timer.
// The existing poller must explicitly call runOnce and await stop on shutdown.
// Runtime transport adapters must preserve test isolation, cancellation, bounded
// responses and single-attempt creation; uncertain creation must never be retried.
export function createPortalRouterMaintenance(options: {
  pool: Pick<Pool,'connect'>;
  snapshot: (signal: AbortSignal) => Promise<RouterSnapshot>;
  restoration: Pick<RestorationOptions,'lookup' | 'create' | 'decrypt'>;
  enabled?: boolean;
  onFailure?: WorkerOptions['onFailure'];
}): ReturnType<typeof createRouterMaintenanceWorker> {
  if (!options || typeof options.pool?.connect !== 'function' || typeof options.snapshot !== 'function' ||
      !options.restoration || typeof options.restoration.lookup !== 'function' ||
      typeof options.restoration.create !== 'function' || typeof options.restoration.decrypt !== 'function' ||
      options.enabled !== undefined && typeof options.enabled !== 'boolean' ||
      options.onFailure !== undefined && typeof options.onFailure !== 'function') {
    throw new Error('MAINTENANCE_RUNTIME_CONFIGURATION_INVALID');
  }
  const adoption = createRouterReferenceAdoption({ pool: options.pool,snapshot: options.snapshot });
  const restoration = createRouterAccessRestoration({
    pool: options.pool,snapshot: options.snapshot,lookup: options.restoration.lookup,
    create: options.restoration.create,decrypt: options.restoration.decrypt
  });
  const deletion = createDatabaseOnlyGuestDeletion({ pool: options.pool,snapshot: options.snapshot });
  return createRouterMaintenanceWorker({
    pool: options.pool,enabled: options.enabled === true,onFailure: options.onFailure,
    // This method performs full fresh-state validation for every plan action;
    // it does not execute adoption and does not relax any operation blocker.
    revalidate: context => adoption.revalidate(context),
    executors: {
      adopt_router: context => adoption.execute(context),
      restore_router: context => restoration.execute(context),
      delete_database: context => deletion.execute(context)
    }
  });
}

// Concrete transport binding; keeps the capability-injected factory above available.
// The caller supplies its existing validated pool, router config and decrypt function.
// Construction validates TLS configuration but performs no router request or polling.
export function createConfiguredPortalRouterMaintenance(options: {
  pool: Pick<Pool,'connect'>;
  mikrotik: MikroTikClientConfig;
  decrypt: RestorationOptions['decrypt'];
  transportOptions?: Parameters<typeof createRouterMaintenanceTransport>[1];
  enabled?: boolean;
  onFailure?: WorkerOptions['onFailure'];
}): ReturnType<typeof createRouterMaintenanceWorker> {
  if (!options || typeof options.pool?.connect !== 'function' || typeof options.decrypt !== 'function' ||
      options.enabled !== undefined && typeof options.enabled !== 'boolean' ||
      options.onFailure !== undefined && typeof options.onFailure !== 'function') {
    throw new Error('MAINTENANCE_RUNTIME_CONFIGURATION_INVALID');
  }
  const transport = createRouterMaintenanceTransport(options.mikrotik,options.transportOptions);
  return createPortalRouterMaintenance({
    pool: options.pool,snapshot: transport.snapshot,enabled: options.enabled,onFailure: options.onFailure,
    restoration: { lookup: transport.lookup,create: transport.create,decrypt: options.decrypt }
  });
}
