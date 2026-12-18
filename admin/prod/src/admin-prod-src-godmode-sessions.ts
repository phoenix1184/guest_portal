import { authenticated } from "./admin-prod-src-actor.js";
import { createHash, randomBytes } from "node:crypto";
import type { RequestActor } from "./admin-prod-src-actor.js";
import type { GodmodeCredentials } from "./admin-prod-src-godmode-credentials.js";

export const GODMODE_SESSION_TTL_MS = 10 * 60_000;
export const GODMODE_ATTEMPT_WINDOW_MS = 15 * 60_000;
export type GodmodeUnlockResult =
  | { status: "unlocked"; token: string; expiresAt: number }
  | { status: "disabled" | "rejected" | "busy" }
  | { status: "rate_limited"; retryAfter: number };

type Session = { subject: string; expiresAt: number };
type Budget = { used: number; expiresAt: number };

function principal(actor: RequestActor): string | null {
  if (!actor || typeof actor !== "object") return null;
  const subject = actor.subject;
  return authenticated(actor) && typeof subject === "string" &&
    subject === actor.username && subject.length > 0 && subject.length <= 256 &&
    subject === subject.trim() && !/[\u0000-\u001f\u007f,]/u.test(subject)
    ? subject : null;
}

function tokenKey(value: unknown): string | null {
  return typeof value === "string" && value.length === 43 && /^[A-Za-z0-9_-]+$/.test(value)
    ? createHash("sha256").update(value).digest("hex") : null;
}

// Invoke only after the existing admin proxy/identity/origin guard.
// This module grants a short-lived elevation, never permission for a specific deletion.
export function createGodmodeSessions(credentials: GodmodeCredentials, now: () => number = Date.now) {
  const sessions = new Map<string, Session>();
  const attempts = new Map<string, Budget>();
  let globalBudget: Budget = { used: 0, expiresAt: 0 };
  let verifying = false;

  function prune(time: number): void {
    for (const [key, value] of sessions) if (value.expiresAt <= time) sessions.delete(key);
    for (const [key, value] of attempts) if (value.expiresAt <= time) attempts.delete(key);
    if (globalBudget.expiresAt <= time) globalBudget = { used: 0, expiresAt: time + 60_000 };
  }

  function inspect(actor: RequestActor, token: unknown): { expiresAt: number } | null {
    if (!credentials.enabled) return null;
    const subject = principal(actor);
    const key = tokenKey(token);
    if (!subject || !key) return null;
    prune(now());
    const session = sessions.get(key);
    return session?.subject === subject ? { expiresAt: session.expiresAt } : null;
  }

  return Object.freeze({
    async unlock(actor: RequestActor, password: unknown): Promise<GodmodeUnlockResult> {
      if (!credentials.enabled) return { status: "disabled" };
      const subject = principal(actor);
      if (!subject) return { status: "rejected" };
      const time = now();
      prune(time);
      const budget = attempts.get(subject) ?? { used: 0, expiresAt: time + GODMODE_ATTEMPT_WINDOW_MS };
      const blockedUntil = Math.max(budget.used >= 5 ? budget.expiresAt : 0,
        globalBudget.used >= 20 ? globalBudget.expiresAt : 0);
      if (blockedUntil > time) {
        return { status: "rate_limited", retryAfter: Math.max(1, Math.ceil((blockedUntil - time) / 1000)) };
      }
      if (verifying) return { status: "busy" };
      if (!attempts.has(subject) && attempts.size >= 1024) {
        return { status: "rate_limited", retryAfter: 60 };
      }
      attempts.set(subject, { used: budget.used + 1, expiresAt: budget.expiresAt });
      globalBudget.used += 1;
      verifying = true;
      let accepted = false;
      try { accepted = await credentials.verify(password); }
      catch { accepted = false; }
      finally { verifying = false; }
      if (!accepted) return { status: "rejected" };
      const grantedAt = now();
      prune(grantedAt);
      attempts.delete(subject);
      for (const [key, session] of sessions) if (session.subject === subject) sessions.delete(key);
      if (sessions.size >= 256) return { status: "busy" };
      const token = randomBytes(32).toString("base64url");
      const expiresAt = grantedAt + GODMODE_SESSION_TTL_MS;
      const key = tokenKey(token);
      if (!key) return { status: "rejected" };
      sessions.set(key, { subject, expiresAt });
      return { status: "unlocked", token, expiresAt };
    },
    inspect,
    // Ends every elevated session of one user (local logout).
    revokeSubject(subject: string): number {
      let removed = 0;
      for (const [key, session] of sessions) if (session.subject === subject) { sessions.delete(key); removed += 1; }
      return removed;
    },
    revoke(actor: RequestActor, token: unknown): boolean {
      if (!inspect(actor, token)) return false;
      const key = tokenKey(token);
      return key !== null && sessions.delete(key);
    }
  });
}
