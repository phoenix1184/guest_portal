import type { IncomingHttpHeaders } from "node:http";

export type RequestActor = {
  subject: string | null;
  username: string | null;
  email: string | null;
  source: string | null;
};

export function getRequestActor(
  headers: IncomingHttpHeaders
): RequestActor {
  const anonymous: RequestActor = {
    subject: null,
    username: null,
    email: null,
    source: null
  };

  const mode = process.env.ADMIN_AUTH_MODE?.trim() ?? "trusted-proxy";
  if (mode !== "trusted-proxy") return anonymous;

  const userHeader = (process.env.ADMIN_AUTH_USER_HEADER?.trim() ?? "x-forwarded-user").toLowerCase();
  const value = headers[userHeader];
  if (typeof value !== "string" || !value.trim()) return anonymous;

  const username = value.trim();
  return {
    subject: username,
    username,
    email: null,
    source: "trusted-proxy"
  };
}
