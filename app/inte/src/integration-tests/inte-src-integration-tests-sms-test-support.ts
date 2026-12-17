import assert from "node:assert/strict";
import { randomBytes, randomInt } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

// Test support for SMS integration tests. Not a test file itself (no *.test.js suffix).
// The mock gateway imitates the seven.io /api/sms endpoint on 127.0.0.1 only.

export const SEVEN_GATEWAY_URL = "https://gateway.seven.io/api/sms";

/** API key of the seven test configuration (fails if another provider is configured). */
export function sevenKey(sms: { provider: { name: string } }): string {
  const provider = sms.provider as { name: string; apiKey?: unknown };
  assert.equal(provider.name, "seven", "SMS integration tests expect SMS_PROVIDER=seven");
  assert.equal(typeof provider.apiKey, "string");
  return provider.apiKey as string;
}

/** seven receives the challenge UUID unchanged as foreign_id; check the format and return it as challenge ID. */
export function challengeIdFromReference(reference: string): string {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(reference)) {
    throw new Error("unexpected SMS reference format");
  }
  return reference;
}

export type GatewayBehavior =
  | { kind: "accept" }
  | { kind: "http_status"; status: number }
  | { kind: "provider_error"; errorCode: number }
  | { kind: "message_rejected" }
  | { kind: "malformed" }
  | { kind: "delay"; ms: number };

export type GatewayRequest = {
  headers: IncomingMessage["headers"];
  body: { to: string; text: string; from: string; foreign_id: string };
  receivedAt: number;
};

export type MockSmsGateway = {
  requests: GatewayRequest[];
  transport: typeof fetch;
  setBehavior(behavior: GatewayBehavior): void;
  reset(): void;
  lastCode(): string;
  close(): Promise<void>;
};

export async function startMockSmsGateway(): Promise<MockSmsGateway> {
  const requests: GatewayRequest[] = [];
  let behavior: GatewayBehavior = { kind: "accept" };
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      if (req.method !== "POST" || req.url !== "/api/sms") {
        res.writeHead(404).end();
        return;
      }
      let body: GatewayRequest["body"];
      try {
        body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      } catch {
        res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ success: "900" }));
        return;
      }
      requests.push({ headers: req.headers, body, receivedAt: Date.now() });
      const accepted = JSON.stringify({ success: "100", messages: [{ id: "1", success: true, error: null, error_text: null }] });
      const json = (status: number, payload: string) =>
        res.writeHead(status, { "content-type": "application/json" }).end(payload);
      switch (behavior.kind) {
        case "accept": return json(200, accepted);
        case "http_status": return json(behavior.status, JSON.stringify({}));
        case "provider_error": return json(200, JSON.stringify({ success: String(behavior.errorCode), messages: [] }));
        case "message_rejected": return json(200, JSON.stringify({ success: "100", messages: [{
          id: "1", success: false, error: "10", error_text: "mock" }] }));
        case "malformed": return res.writeHead(200, { "content-type": "application/json" }).end("{not-json");
        case "delay": {
          const timer = setTimeout(() => { if (!res.destroyed) json(200, accepted); }, behavior.ms);
          res.on("close", () => clearTimeout(timer));
          return;
        }
      }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  const transport: typeof fetch = async (input, init) => {
    // Guard: only the seven.io endpoint is accepted and always redirected to the local mock.
    assert.equal(String(input), SEVEN_GATEWAY_URL, "SMS adapter called an unexpected URL");
    return fetch(`http://127.0.0.1:${port}/api/sms`, init);
  };
  return {
    requests,
    transport,
    setBehavior(next) { behavior = next; },
    reset() { requests.length = 0; behavior = { kind: "accept" }; },
    lastCode() {
      const content = requests.at(-1)?.body.text ?? "";
      const match = /#([A-Z0-9]{4,6})$/.exec(content);
      assert.ok(match, "SMS text contains no AutoFill code");
      return match[1]!;
    },
    async close() {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  };
}

export type CapturedLog = { level: string; fields: Record<string, unknown>; message: string };

export function captureLogger() {
  const entries: CapturedLog[] = [];
  const write = (level: string) => (fields: unknown, message?: string) => {
    entries.push({ level, fields: (fields ?? {}) as Record<string, unknown>, message: message ?? "" });
  };
  return {
    entries,
    logger: { info: write("info"), warn: write("warn"), error: write("error"), debug: write("debug") } as never
  };
}

export function randomTestPhone(): string {
  // Swiss mobile number range, E.164; random per test to isolate send budgets.
  return `+4179${String(randomInt(0, 10_000_000)).padStart(7, "0")}`;
}

export function randomTestMac(): string {
  return "02:" + randomBytes(5).toString("hex").match(/../g)!.join(":").toUpperCase();
}
