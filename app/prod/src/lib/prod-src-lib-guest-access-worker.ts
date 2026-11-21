import { createHash, randomUUID } from "node:crypto";
import type { WorkerPulse } from "./prod-src-lib-worker-pulse.js";
import { expiredRegistrationQuery } from "./prod-src-lib-expiry-cleanup.js";
import { pool } from "../db/prod-src-db-index.js";
import { config } from "../prod-src-config.js";
import { MikroTikClient } from "./prod-src-lib-mikrotik-client.js";
import { readMikrotikTlsConfig } from "./prod-src-lib-mikrotik-tls-config.js";
import { createMikrotikFetch } from "./prod-src-lib-mikrotik-tls-transport.js";
import { revokeGuestRouterAccess, revokeGuestRouterAccessAuthoritatively, type GuestRouterReference } from "./prod-src-lib-guest-revocation.js";
import { deleteGuestData } from "./prod-src-lib-delete-guest-data.js";
import type { GuestRevocationTransport, RouterSnapshot } from "./prod-src-lib-guest-revocation.js";
import { compareRouterState } from "./prod-src-lib-router-reconciliation.js";
import { loadRouterReferenceInventory } from "./prod-src-lib-router-reference-inventory.js";
import { createConfiguredPortalRouterMaintenance } from "./prod-src-lib-router-maintenance-runtime.js";
import { decryptCredential, encryptCredential } from "./prod-src-lib-credential-crypto.js";
import { createConfiguredPortalRouterImport } from "./prod-src-lib-router-import-worker.js";

type WorkerLogger = {
  debug?(object: Record<string, unknown>, message: string): void;
  info(object: Record<string, unknown>, message: string): void;
  warn(object: Record<string, unknown>, message: string): void;
  error(object: Record<string, unknown>, message: string): void;
};

function logCleanupDeviceContext(
  logger: WorkerLogger,
  candidate: { id: string; registration_id: number },
  targets: readonly { device_id: unknown; client_mac: unknown }[],
  outcome: "revoked" | "deleted"
): void {
  try {
    if (!logger.debug) return;
    const seen = new Set<number>();
    for (const target of targets) {
      const deviceId = target.device_id;
      if (typeof deviceId !== "number" || !Number.isSafeInteger(deviceId) ||
          deviceId <= 0 || seen.has(deviceId)) continue;
      seen.add(deviceId);
      const value = typeof target.client_mac === "string" ? target.client_mac.trim() : "";
      const clientMac = /^(?:[0-9a-f]{2}:){5}[0-9a-f]{2}$/i.test(value) ? value.toUpperCase() : null;
      logger.debug({
        event: "guest_access_cleanup_device", registrationId: candidate.registration_id,
        operationId: candidate.id, deviceId, clientMac,
        phase: "cleanup_committed", outcome
      }, "Guest cleanup device context after committed cleanup");
    }
  } catch { /* Diagnostic logging must not change cleanup results. */ }
}

export async function startGuestAccessWorker(logger: WorkerLogger, options: {
  once?: boolean; testTransport?: GuestRevocationTransport;
  reconciliation?: { runOnce(): Promise<unknown>; stop(): Promise<void> };
  pulse?: WorkerPulse;
} = {}): Promise<() => Promise<void>> {
  const testMode = process.env.APP_ENV?.trim() === "test";
  if (options.testTransport && (!testMode || options.once !== true)) {
    throw new Error("Worker test transport requires APP_ENV=test and once=true.");
  }
  if (testMode && !options.testTransport) return async () => {};
  // Fail startup instead of claiming the deployment is functional without migration 010.
  await pool.query("SELECT access_revoked_at,access_revocation_operation_id FROM public.registrations LIMIT 0");
  await pool.query("SELECT id,status FROM public.guest_access_operations LIMIT 0");
  // No live maintenance transport is constructed on the legacy test path.
  // Execution requires a valid actor-bound confirmed plan and fresh worker validation.
  const maintenance = testMode ? undefined : createConfiguredPortalRouterMaintenance({
    pool, mikrotik: config.mikrotik, decrypt: decryptCredential, enabled: true,
    onFailure: phase => logger.error({ event: "router_maintenance_worker_failed", phase },
      "Router maintenance worker did not confirm completion")
  });
  const importFlag = process.env.ROUTER_IMPORT_ENABLED?.trim();
  if (importFlag !== undefined && importFlag !== "" && !["true", "false"].includes(importFlag)) {
    throw new Error("ROUTER_IMPORT_ENABLE_INVALID");
  }
  const routerImport = testMode || importFlag !== "true" ? undefined : createConfiguredPortalRouterImport({
    pool, mikrotik: config.mikrotik, encrypt: encryptCredential, enabled: true,
    onFailure: phase => {
      try { logger.error({ event: "router_import_worker_failed", phase }, "Router import completion unconfirmed"); }
      catch { /* Logging must not affect the worker outcome. */ }
    }
  });
  let stopped = false;
  let active: Promise<void> | undefined;

  async function processQueue(): Promise<void> {
    const candidates = await pool.query(`
      SELECT id,registration_id FROM public.guest_access_operations
      WHERE status='pending' OR (status='retry_pending' AND next_attempt_at<=now())
         OR (status='running' AND lease_until<now())
      ORDER BY (idempotency_key LIKE 'authoritative:%') DESC,requested_at LIMIT 10`);
    if (candidates.rows.length) options.pulse?.markBusy();
    for (const candidate of candidates.rows) {
      if (stopped) break;
      let client = await pool.connect();
      let clientHeld = true;
      try {
        await client.query("BEGIN");
        await client.query("SET LOCAL lock_timeout='5s'");
        await client.query("SET LOCAL statement_timeout='30s'");
        const locked = await client.query(
          "SELECT pg_try_advisory_xact_lock($1::bigint) AS locked", [candidate.registration_id]);
        if (!locked.rows[0].locked) { await client.query("ROLLBACK"); continue; }
        const registration = await client.query(`
          SELECT id FROM public.registrations WHERE id=$1
            AND access_revoked_at IS NOT NULL AND access_revocation_operation_id=$2
          FOR UPDATE`, [candidate.registration_id, candidate.id]);
        if (!registration.rowCount) { await client.query("ROLLBACK"); continue; }
        const operation = await client.query(`
          SELECT * FROM public.guest_access_operations WHERE id=$1 AND
            (status='pending' OR (status='retry_pending' AND next_attempt_at<=now())
             OR (status='running' AND lease_until<now())) FOR UPDATE SKIP LOCKED`, [candidate.id]);
        if (!operation.rowCount) { await client.query("ROLLBACK"); continue; }
        // This prefix is dispatch metadata, never authorization by itself.
        const authoritative = String(operation.rows[0].idempotency_key).startsWith("authoritative:");
        const approvalId = /^authoritative:([1-9][0-9]{0,18})$/.exec(String(operation.rows[0].idempotency_key))?.[1];
        let approval: { id: string; data: { entries: RouterSnapshot; deviceIds: number[]; planDigest: string } } | undefined;
        if (authoritative) {
          let failure = "AUTHORITATIVE_APPROVAL_INVALID";
          await client.query("SAVEPOINT authoritative_validation");
          try {
            if (!approvalId || operation.rows[0].operation_type !== "delete_guest") throw new Error(failure);
            const found = await client.query(`SELECT id,metadata_json FROM public.admin_audit_log
              WHERE id=$1::bigint AND actor_type='authentik_user' AND actor_id=$2
                AND action='guest_authoritative_deletion_confirmed' AND result='success'
                AND target_type='registration' AND target_id=$3::text
                AND metadata_json->>'operationId'=$4 AND metadata_json->>'scope'='registration_and_router'
                AND metadata_json->>'executionState'='execution_pending'
                AND metadata_json->>'confirmationText'=('REGISTRIERUNG '||$3::text||' ENDGÜLTIG LÖSCHEN')
                AND occurred_at BETWEEN clock_timestamp()-interval '10 minutes' AND clock_timestamp()
              FOR UPDATE`, [approvalId, operation.rows[0].requested_by, candidate.registration_id, candidate.id]);
            const row = found.rows[0], data = row?.metadata_json;
            if (!row || !data || data.registrationId !== candidate.registration_id ||
                !Number.isSafeInteger(data.createdAt) || !Number.isSafeInteger(data.expiresAt) ||
                data.createdAt > Date.now() || data.expiresAt <= Date.now() || data.expiresAt > data.createdAt + 120000 ||
                !Array.isArray(data.deviceIds) || data.deviceIds.length > 1000 ||
                !data.deviceIds.every((id: unknown) => typeof id === "number" && Number.isSafeInteger(id) && id > 0 && id <= 2147483647) ||
                new Set(data.deviceIds).size !== data.deviceIds.length ||
                typeof data.planDigest !== "string" || !/^[a-f0-9]{64}$/.test(data.planDigest) ||
                String(operation.rows[0].requested_by).startsWith("system:")) throw new Error(failure);
            compareRouterState([], data.entries);
            const kinds = ["users", "sessions", "cookies"] as const;
            const entries = data.entries as RouterSnapshot;
            const owns = new RegExp("^guest-" + candidate.registration_id + "-[1-9][0-9]*-[a-f0-9]{8}$");
            if (kinds.reduce((count, kind) => count + entries[kind].length, 0) > 100 ||
                kinds.some(kind => entries[kind].some(entry => !owns.test(entry.username) || /^\*0+$/.test(entry.id)))) throw new Error(failure);
            const deviceIds = [...data.deviceIds].sort((a: number, b: number) => a - b);
            const canonical = [1, candidate.registration_id, candidate.id, operation.rows[0].requested_by,
              data.createdAt, data.expiresAt, deviceIds, ...kinds.map(kind => entries[kind].map(entry =>
                JSON.stringify([entry.id, entry.username])).sort())];
            if (createHash("sha256").update(JSON.stringify(canonical)).digest("hex") !== data.planDigest) throw new Error(failure);
            const devices = await client.query("SELECT id FROM public.registration_devices WHERE registration_id=$1 ORDER BY id", [candidate.registration_id]);
            if (JSON.stringify(devices.rows.map(device => device.id)) !== JSON.stringify(deviceIds)) {
              failure = "AUTHORITATIVE_DEVICES_CHANGED"; throw new Error(failure);
            }
            const inventory = await loadRouterReferenceInventory(client);
            if (inventory.references.some(reference => {
              const match = /^guest-([1-9][0-9]*)-([1-9][0-9]*)-[a-f0-9]{8}$/.exec(reference.username);
              return reference.registrationId === candidate.registration_id &&
                (!match || Number(match[1]) !== candidate.registration_id || Number(match[2]) !== reference.deviceId) ||
                !!match && Number(match[1]) === candidate.registration_id && reference.registrationId !== candidate.registration_id;
            })) { failure = "AUTHORITATIVE_OWNER_CONFLICT"; throw new Error(failure); }
            const producers = await client.query(`SELECT 1 FROM public.guest_activation_operations
              WHERE registration_id=$1 AND claim_token IS NOT NULL
                AND (lease_until IS NULL OR lease_until>clock_timestamp()-interval '2 minutes') LIMIT 1`, [candidate.registration_id]);
            if (producers.rowCount) { failure = "AUTHORITATIVE_WORKER_ACTIVE"; throw new Error(failure); }
            approval = { id: String(row.id), data: { entries, deviceIds, planDigest: data.planDigest } };
            await client.query("RELEASE SAVEPOINT authoritative_validation");
          } catch {
            await client.query("ROLLBACK TO SAVEPOINT authoritative_validation");
            await client.query(`UPDATE public.guest_access_operations SET status='needs_review',
              claim_token=NULL,lease_until=NULL,next_attempt_at=NULL,completed_at=NULL,last_error_code=$2,updated_at=now()
              WHERE id=$1`, [candidate.id, failure]);
            if (approvalId) await client.query(`UPDATE public.admin_audit_log SET metadata_json=metadata_json||
              jsonb_build_object('executionState','needs_review','errorCode',$4::text)
              WHERE id=$1::bigint AND actor_id=$2 AND metadata_json->>'operationId'=$3
                AND action='guest_authoritative_deletion_confirmed'`, [approvalId, operation.rows[0].requested_by, candidate.id, failure]);
            await client.query("COMMIT");
            logger.warn({ event: "guest_authoritative_deletion_blocked", operationId: candidate.id, errorCode: failure }, "Authoritative deletion not started");
            continue;
          }
        }
        const attempts = operation.rows[0].attempt_count + 1;
        let deletedGuest = false;
        const claimToken = randomUUID();
        await client.query(`
          UPDATE public.guest_access_operations SET status='running',attempt_count=$2,
            claim_token=$3,lease_until=now()+interval '10 minutes',next_attempt_at=NULL,updated_at=now()
          WHERE id=$1`, [candidate.id, attempts, claimToken]);
        if (approval) {
          await client.query(`UPDATE public.guest_activation_operations SET status='cancelled',
            cancellation_requested_at=COALESCE(cancellation_requested_at,clock_timestamp()),
            claim_token=NULL,lease_until=NULL,next_attempt_at=NULL,completed_at=clock_timestamp(),
            last_error_code='AUTHORITATIVE_DELETION',updated_at=clock_timestamp()
            WHERE registration_id=$1 AND status<>'succeeded'`, [candidate.registration_id]);
          await client.query(`UPDATE public.guest_access_reactivations SET status='cancelled',next_attempt_at=NULL,
            completed_at=NULL,last_error_code='AUTHORITATIVE_DELETION',updated_at=clock_timestamp()
            WHERE registration_id=$1 AND status<>'succeeded'`, [candidate.registration_id]);
          const receipt = await client.query(`UPDATE public.admin_audit_log SET metadata_json=metadata_json||
            jsonb_build_object('executionState','executing','claimFingerprint',$2::text)
            WHERE id=$1::bigint AND metadata_json->>'executionState'='execution_pending' RETURNING id`,
            [approval.id, createHash("sha256").update(claimToken).digest("hex")]);
          if (receipt.rowCount !== 1) throw new Error("AUTHORITATIVE_APPROVAL_INVALID");
        }
        const targets = await client.query(`
          SELECT t.mikrotik_username,t.mikrotik_user_id,d.id AS device_id,d.client_mac
          FROM public.guest_access_operation_targets t
          LEFT JOIN public.registration_devices d ON d.id=t.device_id
            AND d.registration_id=$2
          WHERE t.operation_id=$1
          UNION ALL
          SELECT t.mikrotik_username,t.mikrotik_user_id,d.id AS device_id,d.client_mac
          FROM public.guest_access_reactivation_targets t
          JOIN public.guest_access_reactivations a ON a.id=t.reactivation_id
          LEFT JOIN public.registration_devices d ON d.id=t.device_id
            AND d.registration_id=a.registration_id
          WHERE a.registration_id=$2 AND a.status<>'succeeded'
            AND t.router_create_state IN ('confirmed','outcome_unknown')`, [candidate.id,candidate.registration_id]);
        await client.query("COMMIT");
        client.release();
        clientHeld = false;
        // The overall transport budget is shorter than the ten-minute claim lease.
        const phaseSignal = AbortSignal.timeout(8 * 60_000);
        const routerFetch = options.testTransport ? fetch : createMikrotikFetch(
          config.mikrotik.baseUrl,
          readMikrotikTlsConfig(config.mikrotik.baseUrl)
        );
        const transport = options.testTransport ?? new MikroTikClient(config.mikrotik, (input, init) =>
          routerFetch(input, { ...init, signal: init?.signal
            ? AbortSignal.any([init.signal, phaseSignal]) : phaseSignal })).guestRevocationTransport();
        const references = new Map<string, GuestRouterReference>();
        let errorCode: string | null = null;
        let routerVerifiedAt: string | undefined;
        try {
          if (approval) {
            const fingerprint = createHash("sha256").update(claimToken).digest("hex");
            const assertOwnership = async () => {
              phaseSignal.throwIfAborted();
              const owned = await pool.query({ text: `SELECT o.id FROM public.guest_access_operations o
                JOIN public.registrations r ON r.id=o.registration_id AND r.access_revocation_operation_id=o.id
                JOIN public.admin_audit_log a ON a.id=$3::bigint
                WHERE o.id=$1 AND o.claim_token=$2 AND o.status='running' AND o.operation_type='delete_guest'
                  AND o.lease_until>clock_timestamp() AND r.access_revoked_at IS NOT NULL
                  AND a.actor_id=o.requested_by AND a.action='guest_authoritative_deletion_confirmed'
                  AND a.metadata_json->>'executionState'='executing'
                  AND a.metadata_json->>'claimFingerprint'=$4 AND a.metadata_json->>'planDigest'=$5
                  AND NOT EXISTS(SELECT 1 FROM public.guest_activation_operations p WHERE p.registration_id=r.id
                    AND p.claim_token IS NOT NULL AND (p.lease_until IS NULL OR p.lease_until>clock_timestamp()))
                  AND NOT EXISTS(SELECT 1 FROM public.guest_access_reactivations p WHERE p.registration_id=r.id
                    AND p.status IN ('pending','retry_pending'))`,
                values: [candidate.id, claimToken, approval!.id, fingerprint, approval!.data.planDigest], query_timeout: 12000
              } as import("pg").QueryConfig & { query_timeout: number });
              phaseSignal.throwIfAborted();
              if (owned.rowCount !== 1) throw new Error("AUTHORITATIVE_CLAIM_CHANGED");
            };
            const verified = await revokeGuestRouterAccessAuthoritatively(candidate.registration_id, approval.data.entries, {
              async snapshot() { await assertOwnership(); return transport.snapshot(); },
              async remove(kind, entry) { await assertOwnership(); await transport.remove(kind, entry); }
            });
            routerVerifiedAt = verified.routerVerifiedAt;
          } else {
            for (const target of targets.rows) {
              const previous = references.get(target.mikrotik_username);
              if (previous && previous.userId !== target.mikrotik_user_id) throw new Error("ROUTER_IDENTITY_MISMATCH");
              references.set(target.mikrotik_username, {
                username: target.mikrotik_username, userId: target.mikrotik_user_id
              });
            }
            const assertRegularOwnership = async () => {
              phaseSignal.throwIfAborted();
              const owned = await pool.query({ text: `SELECT o.id FROM public.guest_access_operations o
                JOIN public.registrations r ON r.id=o.registration_id AND r.access_revocation_operation_id=o.id
                WHERE o.id=$1 AND o.claim_token=$2 AND o.registration_id=$3
                  AND o.status='running' AND o.lease_until>clock_timestamp()
                  AND o.operation_type=$4 AND o.requested_by=$5
                  AND r.access_revoked_at IS NOT NULL`,
                values: [candidate.id, claimToken, candidate.registration_id, operation.rows[0].operation_type, operation.rows[0].requested_by], query_timeout: 12000,
              } as import("pg").QueryConfig & { query_timeout: number });
              phaseSignal.throwIfAborted();
              if (owned.rowCount !== 1) throw new Error("AUTHORITATIVE_CLAIM_CHANGED");
            };
            await revokeGuestRouterAccess(candidate.registration_id, [...references.values()], {
              async snapshot() { await assertRegularOwnership(); return transport.snapshot(); },
              async remove(kind, entry) { await assertRegularOwnership(); await transport.remove(kind, entry); }
            });
          }
        } catch (error) {
          const message = error instanceof Error ? error.message : "";
          errorCode = [
            "INVALID_REFERENCE", "INVALID_ROUTER_STATE", "UNKNOWN_ROUTER_REFERENCE",
            "ROUTER_IDENTITY_MISMATCH", "ROUTER_REMOVAL_INCOMPLETE", "ROUTER_STATE_REMAINS",
            "AUTHORITATIVE_DELETION_PLAN_CHANGED", "AUTHORITATIVE_CLAIM_CHANGED"
          ].includes(message) ? message : "ROUTER_UNAVAILABLE";

        }
        client = await pool.connect();
        clientHeld = true;
        await client.query("BEGIN");
        await client.query("SET LOCAL lock_timeout='5s'");
        await client.query("SET LOCAL statement_timeout='30s'");
        const finishLock = await client.query(
          "SELECT pg_try_advisory_xact_lock($1::bigint) AS locked", [candidate.registration_id]);
        if (!finishLock.rows[0].locked) { await client.query("ROLLBACK"); continue; }
        const finishRegistration = await client.query(`
          SELECT id FROM public.registrations WHERE id=$1
            AND access_revoked_at IS NOT NULL AND access_revocation_operation_id=$2
          FOR UPDATE`, [candidate.registration_id, candidate.id]);
        if (!finishRegistration.rowCount) { await client.query("ROLLBACK"); continue; }
        const validClaim = await client.query(`
          SELECT id FROM public.guest_access_operations
          WHERE id=$1 AND registration_id=$2 AND status='running'
            AND claim_token=$3::uuid AND lease_until>clock_timestamp()
            AND operation_type=$4 AND requested_by=$5
          FOR UPDATE`, [candidate.id, candidate.registration_id, claimToken,
            operation.rows[0].operation_type, operation.rows[0].requested_by]);
        if (!validClaim.rowCount) {
          await client.query("ROLLBACK");
          logger.info({ event: "guest_access_stale_claim", operationId: candidate.id },
            "Stale worker result ignored; activation denial retained");
          continue;
        }
        let deleteGuest = operation.rows[0].operation_type === "delete_guest";
        if (!errorCode && deleteGuest &&
            operation.rows[0].requested_by === "system:expiry-cleanup") {
          const retention = await client.query(`${expiredRegistrationQuery}
            SELECT deadline<=now()-interval '10 days' AS deletion_due
            FROM deadlines WHERE id=$1`, [candidate.registration_id]);
          if (retention.rows[0]?.deletion_due !== true) {
            deleteGuest = false;
            await client.query("UPDATE public.guest_access_operations SET operation_type='revoke_access',updated_at=now() WHERE id=$1", [candidate.id]);
          }
        }
        if (errorCode) {
          const review = !!approval || attempts >= 10 || ["INVALID_REFERENCE","ROUTER_IDENTITY_MISMATCH","INVALID_ROUTER_STATE","UNKNOWN_ROUTER_REFERENCE"].includes(errorCode);
          await client.query(`
            UPDATE public.guest_access_operations SET status=$2,claim_token=NULL,lease_until=NULL,
              last_error_code=$3,next_attempt_at=CASE WHEN $2='retry_pending'
                THEN now()+($4::int*interval '1 second') ELSE NULL END,updated_at=now()
            WHERE id=$1`, [candidate.id, review ? "needs_review" : "retry_pending", errorCode,
                          Math.min(300, 5 * 2 ** Math.min(attempts, 6))]);
          if (approval) await client.query(`UPDATE public.admin_audit_log SET metadata_json=metadata_json||
            jsonb_build_object('executionState','needs_review','errorCode',$2::text) WHERE id=$1::bigint`, [approval.id, errorCode]);
          logger.warn({ event: "guest_access_revocation_retry", operationId: candidate.id, errorCode },
            "Guest access revocation pending; new activations remain blocked");
        } else if (deleteGuest) {
          await client.query("SAVEPOINT guest_data_cleanup");
          try {
            if (approval) {
              const devices = await client.query("SELECT id FROM public.registration_devices WHERE registration_id=$1 ORDER BY id", [candidate.registration_id]);
              if (!routerVerifiedAt || JSON.stringify(devices.rows.map(device => device.id)) !== JSON.stringify(approval.data.deviceIds)) {
                throw new Error("AUTHORITATIVE_DEVICES_CHANGED");
              }
              const receipt = await client.query(`UPDATE public.admin_audit_log SET metadata_json=metadata_json||
                jsonb_build_object('executionState','router_absence_confirmed','routerVerifiedAt',$3::text)
                WHERE id=$1::bigint AND metadata_json->>'executionState'='executing'
                  AND metadata_json->>'claimFingerprint'=$2 RETURNING id`,
                [approval.id, createHash("sha256").update(claimToken).digest("hex"), routerVerifiedAt]);
              if (receipt.rowCount !== 1) throw new Error("AUTHORITATIVE_APPROVAL_INVALID");
              await deleteGuestData(client, candidate.registration_id, operation.rows[0].requested_by,
                { operationId: candidate.id, claimToken, approvalId: approval.id });
            } else await deleteGuestData(client, candidate.registration_id, operation.rows[0].requested_by);
            deletedGuest = true;
          } catch (error) {
            await client.query("ROLLBACK TO SAVEPOINT guest_data_cleanup");
            await client.query(`
              UPDATE public.guest_access_operations SET status='needs_review',claim_token=NULL,
                lease_until=NULL,next_attempt_at=NULL,completed_at=NULL,last_error_code='DB_CLEANUP_FAILED',
                updated_at=now() WHERE id=$1`, [candidate.id]);
            const reason = error instanceof Error && [
              "ACTIVATION_CLEANUP_UNVERIFIED", "CROSS_REGISTRATION_REFERENCE", "REGISTRATION_NOT_REMOVED",
              "AUTHORITATIVE_DEVICES_CHANGED", "AUTHORITATIVE_APPROVAL_INVALID", "AUTHORITATIVE_DELETION_NOT_AUTHORIZED",
              "AUTHORITATIVE_DELETION_WORKER_NOT_QUIESCENT", "AUTHORITATIVE_DELETION_PROOF_INVALID"
            ].includes(error.message) ? error.message : "UNCLASSIFIED";
            if (approval) await client.query(`UPDATE public.admin_audit_log SET metadata_json=metadata_json||
              jsonb_build_object('executionState','needs_review','errorCode','DB_CLEANUP_FAILED') WHERE id=$1::bigint`, [approval.id]);
            logger.error({ event: "guest_deletion_needs_review", operationId: candidate.id,
              phase: "database_cleanup", errorCode: "DB_CLEANUP_FAILED", reason }, "Guest data retained after failed deletion");
          }
          await client.query("RELEASE SAVEPOINT guest_data_cleanup");
        } else {
          await client.query(`UPDATE public.guest_access_reactivation_targets t
            SET router_create_state='not_started',mikrotik_user_id=NULL,router_confirmed_at=NULL,
              password_ciphertext=NULL,password_iv=NULL,password_tag=NULL
            FROM public.guest_access_reactivations a
            WHERE a.id=t.reactivation_id AND a.registration_id=$1 AND a.status<>'succeeded'`, [candidate.registration_id]);
          await client.query(`UPDATE public.guest_access_reactivations
            SET status='cancelled',next_attempt_at=NULL,completed_at=NULL,last_error_code='ACCESS_REVOKED',updated_at=now()
            WHERE registration_id=$1 AND status<>'succeeded'`, [candidate.registration_id]);
          await client.query("UPDATE public.hotspot_logins SET active=false WHERE registration_id=$1", [candidate.registration_id]);
          await client.query("UPDATE public.registration_devices SET status='cancelled',updated_at=now() WHERE registration_id=$1",
            [candidate.registration_id]);
          await client.query(`
            UPDATE public.guest_access_operations SET status='succeeded',claim_token=NULL,lease_until=NULL,
              last_error_code=NULL,completed_at=now(),updated_at=now() WHERE id=$1`, [candidate.id]);
          await client.query(`
            INSERT INTO public.admin_audit_log(actor_type,action,target_type,target_id,result,metadata_json)
            VALUES('system','guest_access_revoked','registration',$1,'success',$2::jsonb)`,
            [String(candidate.registration_id), JSON.stringify({ operationId: candidate.id })]);
        }
        await client.query("COMMIT");
        if (!errorCode && (deletedGuest || !deleteGuest)) {
          logCleanupDeviceContext(logger, candidate, targets.rows, deletedGuest ? "deleted" : "revoked");
          if (!deletedGuest) {
            logger.info({ event: "guest_access_revoked", registrationId: candidate.registration_id,
              operationId: candidate.id }, "Guest access revoked");
          }
        }
        if (deletedGuest) {
          logger.info({
            event: operation.rows[0].requested_by === "system:expiry-cleanup"
              ? "guest_cleanup_completed" : "guest_deleted",
            registrationId: candidate.registration_id, operationId: candidate.id
          }, "Guest data deleted after verified router cleanup");
        }
      } catch {
        if (clientHeld) await client.query("ROLLBACK").catch(() => undefined);
        logger.error({ event: "guest_access_worker_failed", operationId: candidate.id }, "Guest access worker failed");
      } finally {
        if (clientHeld) client.release();
      }
    }
  }
  // One existing timer: maintenance and reconciliation share a serialized auxiliary lane.
  // Revocation processing keeps its separate in-flight guard and remains independent.
  let reconciliationActive: Promise<void> | undefined;
  const runReconciliation = (): void => {
    const reconciliation = options.reconciliation;
    if (stopped || (!reconciliation && !maintenance && !routerImport) || reconciliationActive) return;
    reconciliationActive = Promise.resolve().then(async () => {
      if (stopped) return;
      // runOnce() is true when the lane processed something: keep the busy pace then.
      if (await maintenance?.runOnce()) options.pulse?.markBusy();
      if (!stopped && await routerImport?.runOnce()) options.pulse?.markBusy();
      if (!stopped && await reconciliation?.runOnce() === true) options.pulse?.markBusy();
    })
      .catch(() => {
        try {
          logger.error({ event: "router_reconciliation_queue_unavailable" }, "Router reconciliation queue unavailable");
        } catch { /* Optional diagnostics must not interrupt the existing worker. */ }
      }).finally(() => { reconciliationActive = undefined; });
  };
  const stopWorkers = async (): Promise<void> => {
    stopped = true;
    // Signal cancellation before waiting for the auxiliary lane to settle.
    // Await all work even if one shutdown callback rejects.
    const results = await Promise.allSettled([
      active, reconciliationActive,
      Promise.resolve().then(() => maintenance?.stop()),
      Promise.resolve().then(() => routerImport?.stop()),
      Promise.resolve().then(() => options.reconciliation?.stop())
    ]);
    if (results.some(result => result.status === 'rejected')) throw new Error('GUEST_WORKER_SHUTDOWN_UNCONFIRMED');
  };
  if (options.once) {
    await processQueue();
    runReconciliation();
    await reconciliationActive;
    return stopWorkers;
  }
  const tick = () => {
    if (stopped) return;
    runReconciliation();
    if (active) return;
    active = processQueue().catch(() => {
      logger.error({ event: "guest_access_queue_unavailable" }, "Guest access queue unavailable");
    }).finally(() => { active = undefined; });
  };
  if (options.pulse) {
    const unsubscribe = options.pulse.subscribe(tick);
    return async () => {
      unsubscribe();
      await stopWorkers();
    };
  }
  const timer = setInterval(tick, 5_000);
  timer.unref();
  // No guest operation is queued by startup; only explicitly requested operations are processed.
  tick();
  return async () => {
    clearInterval(timer);
    await stopWorkers();
  };
}
