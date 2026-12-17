import type { PoolClient, QueryResultRow } from "pg";
import type { StoredRouterReference } from "./admin-prod-src-router-reconciliation.js";

const sources = ["hotspot_login", "activation", "revocation", "reactivation"] as const;
export type RouterReferenceSource = typeof sources[number];
export type RouterGuestDetails = {
  databaseEndsAt?: string | null;
  fullName: string | null; hostGuestName: string | null;
  email: string | null; phone: string | null;
  clientMac: string | null; lastIp: string | null;
  registrationStatus: string | null; deviceStatus: string | null;
};
export type RouterReferenceObservation = {
  reference: StoredRouterReference;
  guest?: RouterGuestDetails;
  source: RouterReferenceSource;
  operationStatus: string | null;
  inProgress: boolean;
  requiresReview: boolean;
};
export type RouterReferenceInventory = {
  references: StoredRouterReference[];
  observations: RouterReferenceObservation[];
};

type InventoryRow = QueryResultRow & {
  database_ends_at?: Date | string | null;
  registration_id: number; device_id: number;
  mikrotik_username: string; mikrotik_user_id: string | null;
  expected_presence: "present" | "absent";
  source_kind: RouterReferenceSource; operation_status: string | null;
  reference_valid: boolean;
  full_name?: string | null; host_guest_name?: string | null;
  email?: string | null; phone?: string | null;
  client_mac?: string | null; last_ip?: string | null;
  registration_status?: string | null; device_status?: string | null;
};

// One statement provides a consistent database view. No credentials are selected.
export const ROUTER_REFERENCE_INVENTORY_SQL = `
WITH inventory AS (
  SELECT h.registration_id,h.device_id,h.mikrotik_username,h.mikrotik_user_id,
    CASE WHEN h.active=true AND r.access_revoked_at IS NULL AND r.status='verified'
      THEN 'present' ELSE 'absent' END AS expected_presence,
    'hotspot_login' AS source_kind, rev.status AS operation_status,
    (r.id IS NOT NULL AND d.id IS NOT NULL) AS reference_valid
  FROM public.hotspot_logins h
  LEFT JOIN public.registrations r ON r.id=h.registration_id
  LEFT JOIN public.registration_devices d ON d.id=h.device_id AND d.registration_id=h.registration_id
  LEFT JOIN public.guest_access_operations rev ON rev.id=r.access_revocation_operation_id

  UNION ALL
  SELECT o.registration_id,o.device_id,o.mikrotik_username,o.mikrotik_user_id,
    CASE WHEN r.access_revoked_at IS NOT NULL OR o.status IN ('cancelled','cleanup_pending')
      OR o.router_create_state='not_started' THEN 'absent' ELSE 'present' END,
    'activation',o.status,(r.id IS NOT NULL AND d.id IS NOT NULL)
  FROM public.guest_activation_operations o
  LEFT JOIN public.registrations r ON r.id=o.registration_id
  LEFT JOIN public.registration_devices d ON d.id=o.device_id AND d.registration_id=o.registration_id
  WHERE o.status IS NULL OR o.status NOT IN ('succeeded','cancelled')

  UNION ALL
  SELECT o.registration_id,t.device_id,t.mikrotik_username,t.mikrotik_user_id,
    'absent','revocation',o.status,(r.id IS NOT NULL AND d.id IS NOT NULL)
  FROM public.guest_access_operation_targets t
  LEFT JOIN public.guest_access_operations o ON o.id=t.operation_id
  LEFT JOIN public.registrations r ON r.id=o.registration_id
  LEFT JOIN public.registration_devices d ON d.id=t.device_id AND d.registration_id=o.registration_id
  WHERE o.status IS NULL OR o.status NOT IN ('succeeded','cancelled')

  UNION ALL
  SELECT a.registration_id,t.device_id,t.mikrotik_username,t.mikrotik_user_id,
    CASE WHEN r.access_revoked_at IS NOT NULL OR a.status='cancelled'
      OR t.router_create_state='not_started' THEN 'absent' ELSE 'present' END,
    'reactivation',a.status,(r.id IS NOT NULL AND d.id IS NOT NULL)
  FROM public.guest_access_reactivation_targets t
  LEFT JOIN public.guest_access_reactivations a ON a.id=t.reactivation_id
  LEFT JOIN public.registrations r ON r.id=a.registration_id
  LEFT JOIN public.registration_devices d ON d.id=t.device_id AND d.registration_id=a.registration_id
  WHERE a.status IS NULL OR a.status NOT IN ('succeeded','cancelled')
)
SELECT i.registration_id,i.device_id,i.mikrotik_username,i.mikrotik_user_id,
  i.expected_presence,i.source_kind,i.operation_status,i.reference_valid,
  r.full_name,qr.host_guest_name,r.email,r.phone,
  d.client_mac,d.last_ip,r.status AS registration_status,d.status AS device_status,
  (SELECT CASE WHEN count(*)=1 AND count(h.ends_at)=1
    THEN min(LEAST(h.ends_at,COALESCE(r.expires_at,h.ends_at)))
    ELSE NULL END
   FROM public.hotspot_logins h
   WHERE h.registration_id=i.registration_id AND h.device_id=i.device_id
     AND h.mikrotik_username=i.mikrotik_username
     AND h.mikrotik_user_id IS NOT DISTINCT FROM i.mikrotik_user_id
  ) AS database_ends_at
FROM inventory i
LEFT JOIN public.registrations r ON r.id=i.registration_id
LEFT JOIN public.registration_devices d ON d.id=i.device_id AND d.registration_id=i.registration_id
LEFT JOIN LATERAL (
  SELECT token.host_guest_name
  FROM public.qr_access_tokens token
  WHERE token.consumed_registration_id=i.registration_id
    AND NULLIF(btrim(token.host_guest_name),'') IS NOT NULL
  ORDER BY token.created_at DESC,token.id DESC
  LIMIT 1
) qr ON true
ORDER BY i.registration_id,i.device_id,i.mikrotik_username,i.source_kind
LIMIT 10001
`;

const validId = (value: unknown): value is number => typeof value === "number" &&
  Number.isSafeInteger(value) && value > 0 && value <= 2147483647;
const progressStatuses = new Set(["prepared", "pending", "running", "retry_pending", "cleanup_pending"]);
function guestText(value: unknown, limit: number): string | null {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string" || value.length > limit || /[\u0000-\u001f\u007f]/u.test(value)) {
    throw new Error("ROUTER_REFERENCE_INVENTORY_INVALID");
  }
  return value.trim() || null;
}
function guestDetails(row: InventoryRow): RouterGuestDetails {
  const raw = row.database_ends_at;
  const end = raw instanceof Date ? (Number.isFinite(raw.getTime()) ? raw.toISOString() : '') : raw;
  if (end != null && (typeof end !== 'string' ||
      !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(end) ||
      !Number.isFinite(Date.parse(end)) || new Date(end).toISOString() !== end)) {
    throw new Error("ROUTER_REFERENCE_INVENTORY_INVALID");
  }
  const expiry = Object.prototype.hasOwnProperty.call(row, 'database_ends_at')
    ? { databaseEndsAt: end ?? null } : {};
  return { ...expiry, fullName: guestText(row.full_name, 500), hostGuestName: guestText(row.host_guest_name, 80),
    email: guestText(row.email, 320), phone: guestText(row.phone, 64), clientMac: guestText(row.client_mac, 32),
    lastIp: guestText(row.last_ip, 64), registrationStatus: guestText(row.registration_status, 64), deviceStatus: guestText(row.device_status, 64) };
}

// Importing this module never creates a connection. The caller explicitly supplies a bounded read client.
export async function loadRouterReferenceInventory(client: Pick<PoolClient, "query">): Promise<RouterReferenceInventory> {
  let result;
  try { result = await client.query<InventoryRow>(ROUTER_REFERENCE_INVENTORY_SQL); }
  catch (error) { throw new Error("ROUTER_REFERENCE_INVENTORY_UNAVAILABLE", { cause: error }); }
  if (!result || !Array.isArray(result.rows) || result.rows.length > 10000) {
    throw new Error("ROUTER_REFERENCE_INVENTORY_INVALID");
  }
  const observations: RouterReferenceObservation[] = [];
  for (const row of result.rows) {
    if (!row || typeof row !== "object" || row.reference_valid !== true ||
        !validId(row.registration_id) || !validId(row.device_id) ||
        typeof row.mikrotik_username !== "string" || !row.mikrotik_username.trim() ||
        row.mikrotik_username.length > 160 || /[\u0000-\u001f\u007f]/u.test(row.mikrotik_username) ||
        (row.mikrotik_user_id !== null && (typeof row.mikrotik_user_id !== "string" || !/^\*[a-fA-F0-9]+$/.test(row.mikrotik_user_id))) ||
        !["present", "absent"].includes(row.expected_presence) || !sources.includes(row.source_kind) ||
        (row.operation_status !== null && (typeof row.operation_status !== "string" || !/^[a-z][a-z_]{0,63}$/.test(row.operation_status)))) {
      throw new Error("ROUTER_REFERENCE_INVENTORY_INVALID");
    }
    observations.push({
      reference: { registrationId: row.registration_id, deviceId: row.device_id,
        username: row.mikrotik_username, userId: row.mikrotik_user_id, expectedPresence: row.expected_presence },
      guest: guestDetails(row),
      source: row.source_kind, operationStatus: row.operation_status,
      inProgress: row.operation_status !== null && progressStatuses.has(row.operation_status),
      requiresReview: row.operation_status === "needs_review"
    });
  }
  return { references: observations.map(item => ({ ...item.reference })), observations };
}
