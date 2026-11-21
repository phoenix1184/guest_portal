import assert from "node:assert/strict";
import { createServer, type IncomingMessage } from "node:http";
import test from "node:test";

import {
  MikroTikClient
} from "../../../prod/src/lib/prod-src-lib-mikrotik-client.js";

type MockRequest = {
  method: string;
  url: string;
  authorization?: string;
  body: unknown;
};

type MockResponse = {
  status: number;
  body?: unknown;
};

async function readJson(request: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];

  for await (const chunk of request) {
    chunks.push(Buffer.from(chunk));
  }

  const body = Buffer.concat(chunks).toString("utf8");

  return body ? JSON.parse(body) : null;
}

async function startMockServer(input: {
  respond: (request: MockRequest) => MockResponse;
}): Promise<{
  baseUrl: string;
  requests: MockRequest[];
  close: () => Promise<void>;
}> {
  const requests: MockRequest[] = [];

  const server = createServer(async (request, response) => {
    const mockRequest: MockRequest = {
      method: request.method ?? "",
      url: request.url ?? "",
      authorization: request.headers.authorization,
      body: await readJson(request)
    };

    requests.push(mockRequest);

    const mockResponse = input.respond(mockRequest);
    const body = mockResponse.body === undefined
      ? ""
      : JSON.stringify(mockResponse.body);

    response.statusCode = mockResponse.status;

    if (body) {
      response.setHeader("Content-Type", "application/json");
    }

    response.end(body);
  });

  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });

  const address = server.address();

  if (!address || typeof address === "string") {
    throw new Error("Mock server address unavailable.");
  }

  return {
    baseUrl: `http://127.0.0.1:${address.port}/rest`,
    requests,
    close: async () => {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error) {
            reject(error);
            return;
          }

          resolve();
        });
      });
    }
  };
}

function createClient(
  baseUrl: string,
  options: {
    allowTestTransport?: boolean;
  } = {}
): MikroTikClient {
  return new MikroTikClient(
    {
      baseUrl,
      username: "guestportal-api",
      password: "test-password",
      timeoutMs: 500
    },
    fetch,
    {
      allowTestTransport:
        options.allowTestTransport === true
    }
  );
}

test("Guest network security: invalid, unknown and foreign hosts never reach session lookup or login", async () => {
  const macAddress = "02:11:22:33:44:55";
  const bodies: unknown[] = [
    [], null, { unexpected: true },
    [{ address: "198.51.100.50", "mac-address": macAddress }],
    [{ address: "not-an-ip", "mac-address": macAddress }],
    [{ address: "192.168.10.50", "mac-address": "02:11:22:33:44:66" }],
    [{ "mac-address": macAddress }]
  ];
  for (const body of bodies) {
    const mock = await startMockServer({ respond(request) {
      return { status: 200, body: request.url === "/rest/ip/hotspot/host/print" ? body : [] };
    } });
    try {
      const client = createClient(mock.baseUrl, { allowTestTransport: true });
      await assert.rejects(client.loginHotspotClient({ macAddress, username: "guest-10-20-test", password: "test-only-password" }));
      assert.deepEqual(mock.requests.map(request => request.url), ["/rest/ip/hotspot/host/print"]);
    } finally { await mock.close(); }
  }
});

test("Guest network security: stale or foreign active-session IP is never reused", async () => {
  const macAddress = "02:11:22:33:44:55";
  const username = "guest-10-20-test";
  for (const address of ["198.51.100.50", "192.168.10.99"]) {
    const mock = await startMockServer({ respond(request) {
      if (request.url === "/rest/ip/hotspot/host/print") {
        return { status: 200, body: [{ address: "192.168.10.50", "mac-address": macAddress }] };
      }
      if (request.url === "/rest/ip/hotspot/active/print") {
        return { status: 200, body: [{ address, "mac-address": macAddress, user: username }] };
      }
      return { status: 200, body: {} };
    } });
    try {
      const client = createClient(mock.baseUrl, { allowTestTransport: true });
      assert.equal(await client.loginHotspotClient({ macAddress, username, password: "test-only-password" }), "192.168.10.50");
      assert.deepEqual(mock.requests.map(request => request.url), [
        "/rest/ip/hotspot/host/print", "/rest/ip/hotspot/active/print", "/rest/ip/hotspot/active/login"
      ]);
      assert.deepEqual(mock.requests[2]?.body, {
        ip: "192.168.10.50", "mac-address": macAddress, user: username,
        password: "test-only-password", domain: ""
      });
    } finally { await mock.close(); }
  }
});

test("Guest network security: router lookup failure blocks login without fallback", async () => {
  const mock = await startMockServer({ respond() { return { status: 503, body: { message: "mock unavailable" } }; } });
  try {
    const client = createClient(mock.baseUrl, { allowTestTransport: true });
    await assert.rejects(client.loginHotspotClient({
      macAddress: "02:11:22:33:44:55", username: "guest-10-20-test", password: "test-only-password"
    }));
    assert.deepEqual(mock.requests.map(request => request.url), ["/rest/ip/hotspot/host/print"]);
  } finally { await mock.close(); }
});

const expectedAuthorization = `Basic ${Buffer.from(
  "guestportal-api:test-password"
).toString("base64")}`;

test(
  "blockiert Standard-MikroTik-Transport im Testmodus vor dem Fetch",
  async () => {
    const originalAppEnv = process.env.APP_ENV;
    let fetchCalls = 0;

    try {
      process.env.APP_ENV = "test";

      const client = new MikroTikClient(
        {
          baseUrl: "http://mikrotik.example.test/rest",
          username: "guestportal-api",
          password: "test-password"
        },
        async () => {
          fetchCalls += 1;
          throw new Error("Fetcher darf nicht aufgerufen werden.");
        }
      );

      await assert.rejects(
        client.listHotspotUsers(),
        new Error(
          "External MikroTik transport is blocked in APP_ENV=test."
        )
      );

      assert.equal(fetchCalls, 0);
    } finally {
      if (originalAppEnv === undefined) {
        delete process.env.APP_ENV;
      } else {
        process.env.APP_ENV = originalAppEnv;
      }
    }
  }
);

test(
  "erlaubt bewusst freigegebenen Testtransport im Testmodus",
  async () => {
    const originalAppEnv = process.env.APP_ENV;
    let fetchCalls = 0;

    try {
      process.env.APP_ENV = "test";

      const client = new MikroTikClient(
        {
          baseUrl: "http://mikrotik.example.test/rest",
          username: "guestportal-api",
          password: "test-password"
        },
        async () => {
          fetchCalls += 1;

          return new Response(
            JSON.stringify([
              {
                ".id": "*A1B2"
              }
            ]),
            {
              status: 200,
              headers: {
                "Content-Type": "application/json"
              }
            }
          );
        },
        {
          allowTestTransport: true
        }
      );

      assert.deepEqual(
        await client.listHotspotUsers(),
        [
          {
            id: "*A1B2"
          }
        ]
      );
      assert.equal(fetchCalls, 1);
    } finally {
      if (originalAppEnv === undefined) {
        delete process.env.APP_ENV;
      } else {
        process.env.APP_ENV = originalAppEnv;
      }
    }
  }
);

test(
  "erstellt und löscht einen Hotspot-User über die RouterOS-REST-API",
  async () => {
    const mock = await startMockServer({
      respond(request) {
        if (
          request.method === "PUT" &&
          request.url === "/rest/ip/hotspot/user"
        ) {
          return {
            status: 200,
            body: {
              ".id": "*A1B2"
            }
          };
        }

        if (
          request.method === "POST" &&
          request.url === "/rest/ip/hotspot/user/remove" &&
          JSON.stringify(request.body) === JSON.stringify({ ".id": "*A1B2" })
        ) {
          return {
            status: 200,
            body: {}
          };
        }

        return {
          status: 404,
          body: {
            message: "unexpected request"
          }
        };
      }
    });

    try {
      const client = createClient(mock.baseUrl, {
        allowTestTransport: true
      });

      const user = await client.createHotspotUser({
        username: "guest-10-20-a1b2c3d4",
        password: "temporary-password",
        profile: "default",
        limitUptime: "1d",
        comment: "guest-portal registration 10 device 20"
      });

      await client.deleteHotspotUser(user);

      assert.deepEqual(user, {
        id: "*A1B2",
        username: "guest-10-20-a1b2c3d4"
      });

      assert.equal(mock.requests.length, 2);

      assert.deepEqual(mock.requests[0], {
        method: "PUT",
        url: "/rest/ip/hotspot/user",
        authorization: expectedAuthorization,
        body: {
          name: "guest-10-20-a1b2c3d4",
          password: "temporary-password",
          profile: "default",
          "limit-uptime": "1d",
          comment: "guest-portal registration 10 device 20"
        }
      });

      assert.deepEqual(mock.requests[1], {
        method: "POST",
        url: "/rest/ip/hotspot/user/remove",
        authorization: expectedAuthorization,
        body: {
          ".id": "*A1B2"
        }
      });
    } finally {
      await mock.close();
    }
  }
);

test(
  "meldet RouterOS-Fehler mit Status und Antworttext",
  async () => {
    const mock = await startMockServer({
      respond() {
        return {
          status: 500,
          body: {
            message: "router unavailable"
          }
        };
      }
    });

    try {
      const client = createClient(mock.baseUrl, {
        allowTestTransport: true
      });

      await assert.rejects(
        client.createHotspotUser({
          username: "guest-10-20-a1b2c3d4",
          password: "temporary-password",
          profile: "default",
          limitUptime: "1d",
          comment: "test"
        }),
        new Error(
          'MikroTik API error: 500 {"message":"router unavailable"}'
        )
      );
    } finally {
      await mock.close();
    }
  }
);

test(
  "meldet eine fehlende MikroTik-ID beim Erzeugen eines Users",
  async () => {
    const mock = await startMockServer({
      respond() {
        return {
          status: 200,
          body: {
            name: "guest-10-20-a1b2c3d4"
          }
        };
      }
    });

    try {
      const client = createClient(mock.baseUrl, {
        allowTestTransport: true
      });

      await assert.rejects(
        client.createHotspotUser({
          username: "guest-10-20-a1b2c3d4",
          password: "temporary-password",
          profile: "default",
          limitUptime: "1d",
          comment: "test"
        }),
        new Error(
          "MikroTik returned no valid ID for the newly created hotspot user."
        )
      );
    } finally {
      await mock.close();
    }
  }
);

test(
  "verwendet eine passende aktive Hotspot-Session ohne erneuten Login",
  async () => {
    const macAddress = "AA:BB:CC:DD:EE:FF";
    const username = "guest-10-20-a1b2c3d4";

    const mock = await startMockServer({
      respond(request) {
        if (
          request.method === "POST" &&
          request.url === "/rest/ip/hotspot/host/print"
        ) {
          return {
            status: 200,
            body: [
              {
                address: "192.168.10.50",
                "mac-address": macAddress
              }
            ]
          };
        }

        if (
          request.method === "POST" &&
          request.url === "/rest/ip/hotspot/active/print"
        ) {
          return {
            status: 200,
            body: [
              {
                address: "192.168.10.50",
                "mac-address": macAddress,
                user: username
              }
            ]
          };
        }

        return {
          status: 404,
          body: {
            message: "unexpected request"
          }
        };
      }
    });

    try {
      const client = createClient(mock.baseUrl, {
        allowTestTransport: true
      });

      const address = await client.loginHotspotClient({
        macAddress,
        username,
        password: "temporary-password"
      });

      assert.equal(address, "192.168.10.50");
      assert.equal(mock.requests.length, 2);

      assert.deepEqual(mock.requests[0]?.body, {
        ".proplist": ["address", "mac-address"],
        ".query": [`mac-address=${macAddress}`]
      });

      assert.deepEqual(mock.requests[1]?.body, {
        ".proplist": [".id", "address", "mac-address", "user"],
        ".query": [`mac-address=${macAddress}`]
      });
    } finally {
      await mock.close();
    }
  }
);

test(
  "meldet erneut an, wenn eine aktive Session zu einem anderen User gehört",
  async () => {
    const macAddress = "AA:BB:CC:DD:EE:FF";
    const username = "guest-10-20-a1b2c3d4";

    const mock = await startMockServer({
      respond(request) {
        if (
          request.method === "POST" &&
          request.url === "/rest/ip/hotspot/host/print"
        ) {
          return {
            status: 200,
            body: [
              {
                address: "192.168.10.50",
                "mac-address": macAddress
              }
            ]
          };
        }

        if (
          request.method === "POST" &&
          request.url === "/rest/ip/hotspot/active/print"
        ) {
          return {
            status: 200,
            body: [
              {
                address: "192.168.10.50",
                "mac-address": macAddress,
                user: "old-or-foreign-user"
              }
            ]
          };
        }

        if (
          request.method === "POST" &&
          request.url === "/rest/ip/hotspot/active/login"
        ) {
          return {
            status: 200,
            body: {}
          };
        }

        return {
          status: 404,
          body: {
            message: "unexpected request"
          }
        };
      }
    });

    try {
      const client = createClient(mock.baseUrl, {
        allowTestTransport: true
      });

      const address = await client.loginHotspotClient({
        macAddress,
        username,
        password: "temporary-password"
      });

      assert.equal(address, "192.168.10.50");
      assert.equal(mock.requests.length, 3);

      assert.deepEqual(mock.requests[2]?.body, {
        ip: "192.168.10.50",
        "mac-address": macAddress,
        user: username,
        password: "temporary-password",
        domain: ""
      });
    } finally {
      await mock.close();
    }
  }
);

test(
  "findet den Host und meldet einen neuen Hotspot-Login an",
  async () => {
    const macAddress = "AA:BB:CC:DD:EE:FF";

    const mock = await startMockServer({
      respond(request) {
        if (
          request.method === "POST" &&
          request.url === "/rest/ip/hotspot/host/print"
        ) {
          return {
            status: 200,
            body: [
              {
                address: "192.168.10.50",
                "mac-address": macAddress
              }
            ]
          };
        }

        if (
          request.method === "POST" &&
          request.url === "/rest/ip/hotspot/active/print"
        ) {
          return {
            status: 200,
            body: []
          };
        }

        if (
          request.method === "POST" &&
          request.url === "/rest/ip/hotspot/active/login"
        ) {
          return {
            status: 200,
            body: {}
          };
        }

        return {
          status: 404,
          body: {
            message: "unexpected request"
          }
        };
      }
    });

    try {
      const client = createClient(mock.baseUrl, {
        allowTestTransport: true
      });

      const address = await client.loginHotspotClient({
        macAddress,
        username: "guest-10-20-a1b2c3d4",
        password: "temporary-password"
      });

      assert.equal(address, "192.168.10.50");
      assert.equal(mock.requests.length, 3);

      assert.deepEqual(mock.requests[0]?.body, {
        ".proplist": ["address", "mac-address"],
        ".query": [`mac-address=${macAddress}`]
      });

      assert.deepEqual(mock.requests[1]?.body, {
        ".proplist": [".id", "address", "mac-address", "user"],
        ".query": [`mac-address=${macAddress}`]
      });

      assert.deepEqual(mock.requests[2]?.body, {
        ip: "192.168.10.50",
        "mac-address": macAddress,
        user: "guest-10-20-a1b2c3d4",
        password: "temporary-password",
        domain: ""
      });
    } finally {
      await mock.close();
    }
  }
);
