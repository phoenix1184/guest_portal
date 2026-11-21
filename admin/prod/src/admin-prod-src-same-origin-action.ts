// Shared core of the CSRF check for state-changing admin requests: the Origin header must equal the configured
// public origin, the action header must name exactly this action and Fetch-Metadata may only say same-origin.
// Callers keep their own actor, rate limit and (where used) duplicate-header checks.
export function isSameOriginAdminAction(
  headers: Record<string, unknown>,
  expectedOrigin: string | undefined,
  action: string
): boolean {
  const site = headers["sec-fetch-site"];
  return typeof expectedOrigin === "string" && expectedOrigin !== "" &&
    headers.origin === expectedOrigin &&
    headers["x-guest-admin-action"] === action &&
    (site === undefined || site === "same-origin");
}
