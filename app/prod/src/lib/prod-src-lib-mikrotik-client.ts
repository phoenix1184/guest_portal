import { config } from "../prod-src-config.js";
import { readMikrotikTlsConfig } from "./prod-src-lib-mikrotik-tls-config.js";
import { createMikrotikFetch } from "./prod-src-lib-mikrotik-tls-transport.js";
import type { GuestRevocationTransport, RouterEntry, RouterSnapshot } from "./prod-src-lib-guest-revocation.js";
import { isIpv4InCidr, isValidIpv4, parseIpv4Cidr } from "./prod-src-lib-guest-network.js";
import { t } from "./prod-src-lib-i18n.js";

export type MikroTikClientConfig = {
  baseUrl: string;
  username: string;
  password: string;
  timeoutMs?: number;
};

export type MikroTikClientOptions = {
  allowTestTransport?: boolean;
};

export type MikroTikHotspotUser = {
  id: string;
  username: string;
};

export type MikroTikHotspotHost = {
  address?: string;
  "mac-address"?: string;
  authorized?: string | boolean;
};

export type MikroTikActiveLogin = {
  id?: string;
  address?: string;
  "mac-address"?: string;
  user?: string;
};

export type MikroTikHotspotState = {
  id: string;
};

type FetchLike = (
  input: string | URL | Request,
  init?: RequestInit
) => Promise<Response>;

const testTransportBlockedMessage =
  "External MikroTik transport is blocked in APP_ENV=test.";

function buildBasicAuth(username: string, password: string): string {
  return Buffer.from(`${username}:${password}`).toString("base64");
}

function normalizeBaseUrl(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, "");
}

function isTestEnvironment(): boolean {
  return process.env.APP_ENV?.trim() === "test";
}

function toHotspotStates(
  payload: unknown,
  resourceName: string
): MikroTikHotspotState[] {
  if (!Array.isArray(payload)) {
    throw new Error(
      `MikroTik returned no valid list for ${resourceName}.`
    );
  }

  return payload.map((item, index) => {
    if (
      typeof item !== "object" ||
      item === null ||
      Array.isArray(item)
    ) {
      throw new Error(
        `MikroTik returned no valid entry for ${resourceName} at position ${index}.`
      );
    }

    const id = (item as Record<string, unknown>)[".id"];

    if (typeof id !== "string" || !id.trim()) {
      throw new Error(
        `MikroTik returned no valid ID for ${resourceName} at position ${index}.`
      );
    }

    return { id };
  });
}

export class MikroTikClient {
  private readonly baseUrl: string;
  private readonly authorization: string;
  private readonly timeoutMs: number;
  private readonly fetcher: FetchLike;
  private readonly allowTestTransport: boolean;

  constructor(
    config: MikroTikClientConfig,
    fetcher: FetchLike = fetch,
    options: MikroTikClientOptions = {}
  ) {
    if (!config.baseUrl.trim()) {
      throw new Error("MikroTik baseUrl is required.");
    }

    if (!config.username.trim()) {
      throw new Error("MikroTik username is required.");
    }

    if (!config.password.trim()) {
      throw new Error("MikroTik password is required.");
    }

    this.baseUrl = normalizeBaseUrl(config.baseUrl);
    this.authorization = `Basic ${buildBasicAuth(
      config.username,
      config.password
    )}`;
    this.timeoutMs = config.timeoutMs ?? 15_000;
    this.fetcher = createMikrotikFetch(this.baseUrl, readMikrotikTlsConfig(this.baseUrl), fetcher);
    this.allowTestTransport = options.allowTestTransport === true;
  }

  async createHotspotUser(input: {
    username: string;
    password: string;
    profile: string;
    limitUptime?: string;
    comment: string;
  }): Promise<MikroTikHotspotUser> {
    const response = await this.request("/ip/hotspot/user", {
      method: "PUT",
      body: JSON.stringify({
        name: input.username,
        password: input.password,
        profile: input.profile,
        ...(input.limitUptime
          ? { "limit-uptime": input.limitUptime }
          : {}),
        comment: input.comment
      })
    });

    const created = (await response.json()) as Record<string, unknown>;
    const id = created[".id"];

    if (typeof id !== "string" || !id.trim()) {
      throw new Error(
        "MikroTik returned no valid ID for the newly created hotspot user."
      );
    }

    return {
      id,
      username: input.username
    };
  }

  async deleteHotspotUser(
    user: MikroTikHotspotUser
  ): Promise<void> {
    await this.deleteHotspotUserById(user.id);
  }

  async deleteHotspotUserById(id: string): Promise<void> {
    await this.removeById(
      "/ip/hotspot/user",
      id,
      "MikroTik-Hotspot-User"
    );
  }

  async listHotspotUsers(): Promise<MikroTikHotspotState[]> {
    const response = await this.request(
      "/ip/hotspot/user/print",
      {
        method: "POST",
        body: JSON.stringify({
          ".proplist": [".id"]
        })
      }
    );

    return toHotspotStates(
      await response.json(),
      "Hotspot-User"
    );
  }

  async listHotspotActiveSessions(): Promise<
    MikroTikHotspotState[]
  > {
    const response = await this.request(
      "/ip/hotspot/active/print",
      {
        method: "POST",
        body: JSON.stringify({
          ".proplist": [".id"]
        })
      }
    );

    return toHotspotStates(
      await response.json(),
      "active hotspot sessions"
    );
  }

  async listHotspotCookies(): Promise<MikroTikHotspotState[]> {
    const response = await this.request(
      "/ip/hotspot/cookie/print",
      {
        method: "POST",
        body: JSON.stringify({
          ".proplist": [".id"]
        })
      }
    );

    return toHotspotStates(
      await response.json(),
      "Hotspot-Cookies"
    );
  }

  async deleteHotspotActiveSession(id: string): Promise<void> {
    await this.removeById(
      "/ip/hotspot/active",
      id,
      "MikroTik-Active-Session"
    );
  }

  async deleteHotspotCookie(id: string): Promise<void> {
    await this.removeById(
      "/ip/hotspot/cookie",
      id,
      "MikroTik-Hotspot-Cookie"
    );
  }

  async findHotspotHost(
    macAddress: string
  ): Promise<MikroTikHotspotHost | null> {
    const response = await this.request(
      "/ip/hotspot/host/print",
      {
        method: "POST",
        body: JSON.stringify({
          ".proplist": ["address", "mac-address"],
          ".query": [`mac-address=${macAddress}`]
        })
      }
    );

    const hosts = (await response.json()) as MikroTikHotspotHost[];

    return (
      hosts.find(
        (host) =>
          host["mac-address"] === macAddress &&
          typeof host.address === "string" &&
          host.address.length > 0
      ) ?? null
    );
  }

  // Additive: reverse lookup (IP -> host) for RFC 8908 captive-portal API. Existing MAC lookups are unchanged.
  async findHotspotHostByAddress(
    address: string
  ): Promise<MikroTikHotspotHost | null> {
    if (!isValidIpv4(address)) {
      return null;
    }

    const response = await this.request(
      "/ip/hotspot/host/print",
      {
        method: "POST",
        body: JSON.stringify({
          ".proplist": ["address", "mac-address", "authorized"],
          ".query": [`address=${address}`]
        })
      }
    );

    const hosts = (await response.json()) as MikroTikHotspotHost[];
    const matches = Array.isArray(hosts)
      ? hosts.filter(
          (host) =>
            host.address === address &&
            typeof host["mac-address"] === "string" &&
            host["mac-address"].length > 0
        )
      : [];

    return matches.length === 1 ? matches[0] : null;
  }

  async findActiveHotspotLogin(
    macAddress: string
  ): Promise<MikroTikActiveLogin | null> {
    const response = await this.request(
      "/ip/hotspot/active/print",
      {
        method: "POST",
        body: JSON.stringify({
          ".proplist": [
            ".id",
            "address",
            "mac-address",
            "user"
          ],
          ".query": [`mac-address=${macAddress}`]
        })
      }
    );

    const activeLogins = (
      await response.json()
    ) as MikroTikActiveLogin[];

    return (
      activeLogins.find(
        (entry) => entry["mac-address"] === macAddress
      ) ?? null
    );
  }

  async loginHotspotClient(input: {
    macAddress: string;
    username: string;
    password: string;
  }): Promise<string | null> {
    const host = await this.findHotspotHost(input.macAddress);

    if (
      !host?.address ||
      host["mac-address"] !== input.macAddress ||
      !isValidIpv4(host.address) ||
      !isIpv4InCidr(host.address, parseIpv4Cidr(config.qr.guestNetworkCidr))
    ) {
      throw new Error(
        t("msg.device_no_longer_visible_in_guest", { guestWifiSsid: config.guestWifiSsid })
      );
    }

    const activeLogin = await this.findActiveHotspotLogin(
      input.macAddress
    );

    if (
      activeLogin?.address &&
      activeLogin.address === host.address &&
      activeLogin.user === input.username
    ) {
      return activeLogin.address;
    }

    await this.request("/ip/hotspot/active/login", {
      method: "POST",
      body: JSON.stringify({
        ip: host.address,
        "mac-address": input.macAddress,
        user: input.username,
        password: input.password,
        domain: ""
      })
    });

    return host.address;
  }

  guestActivationTransport(): import('./prod-src-lib-guest-activation-adapter.js').ActivationRouter {
    const lookup = async (username: string) => {
      if (!/^guest-[1-9][0-9]*-[1-9][0-9]*-[a-f0-9]{8}$/.test(username)) throw new Error('INVALID_REFERENCE');
      const response = await this.request('/ip/hotspot/user/print', {
        method: 'POST',
        body: JSON.stringify({ '.proplist': ['.id','name','profile'], '.query': [`name=${username}`] })
      });
      const values: unknown = await response.json();
      if (!Array.isArray(values) || values.length>1) throw new Error('INVALID_ROUTER_STATE');
      return values.map(value => {
        if (!value || typeof value!=='object' || typeof value['.id']!=='string' ||
            !/^\*[a-fA-F0-9]+$/.test(value['.id']) || value['.id']==='*0' || value.name!==username ||
            typeof value.profile!=='string' || !value.profile.trim() || value.profile.length>128) {
          throw new Error('INVALID_ROUTER_STATE');
        }
        return { id:value['.id'] as string,username,profile:value.profile as string };
      });
    };
    return {
      lookup,
      create: async input => {
        const created = await this.createHotspotUser(input);
        const accounts = await lookup(input.username);
        if (accounts.length!==1 || accounts[0]!.id!==created.id || accounts[0]!.profile!==input.profile) {
          throw new Error('ROUTER_IDENTITY_MISMATCH');
        }
        return accounts[0]!;
      },
      login: async input => { await this.loginHotspotClient(input); }
    };
  }

  guestRevocationTransport(options: { includeExpiry?: boolean } = {}): GuestRevocationTransport {
    const readExpiry = (comment: unknown) => {
      if (comment === undefined || comment === '') return { state: 'missing' as const, expiresAt: null };
      if (typeof comment !== 'string' || comment.length > 4096 || /[\x00-\x1f\x7f]/.test(comment)) {
        return { state: 'invalid' as const, expiresAt: null };
      }
      const count = (comment.match(/gp-expiry-/g) ?? []).length;
      if (count === 0) return { state: 'missing' as const, expiresAt: null };
      const markers = comment.split(' | ').filter(part => part.startsWith('gp-expiry-v1='));
      const end = markers[0]?.slice('gp-expiry-v1='.length);
      const valid = count === 1 && markers.length === 1 && typeof end === 'string' &&
        /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(end) &&
        Number.isFinite(Date.parse(end)) && new Date(end).toISOString() === end;
      return valid ? { state: 'valid' as const, expiresAt: end! } : { state: 'invalid' as const, expiresAt: null };
    };
    const resources = { users: "/ip/hotspot/user", sessions: "/ip/hotspot/active", cookies: "/ip/hotspot/cookie" };
    const list = async (kind: keyof RouterSnapshot): Promise<RouterEntry[]> => {
      const field = kind === "users" ? "name" : "user";
      const includeExpiry = kind === 'users' && options.includeExpiry === true;
      const response = await this.request(`${resources[kind]}/print`, {
        method: "POST", body: JSON.stringify({ ".proplist": includeExpiry ? [".id", field, "comment"] : [".id", field] })
      });
      const values: unknown = await response.json();
      if (!Array.isArray(values)) throw new Error("INVALID_ROUTER_STATE");
      return values.map(value => {
        if (!value || typeof value !== "object" || typeof value[".id"] !== "string" ||
            typeof value[field] !== "string") throw new Error("INVALID_ROUTER_STATE");
        return { id: value[".id"], username: value[field], ...(includeExpiry ? { expiry: readExpiry(value['comment']) } : {}) };
      });
    };
    return {
      snapshot: async () => ({
        users: await list("users"), sessions: await list("sessions"), cookies: await list("cookies")
      }),
      remove: async (kind, expected) => {
        if (!Object.hasOwn(resources, kind) || !/^\*[a-fA-F0-9]+$/.test(expected.id) ||
            (kind === "users" && expected.id === "*0")) throw new Error("INVALID_REFERENCE");
        const current = (await list(kind)).find(entry => entry.id === expected.id);
        if (!current) return;
        if (current.username !== expected.username) throw new Error("ROUTER_IDENTITY_MISMATCH");
        await this.removeById(resources[kind], current.id, "Guest router entry");
      }
    };
  }

  private async removeById(
    resourcePath: string,
    id: string,
    resourceName: string
  ): Promise<void> {
    if (!id.trim()) {
      throw new Error(
        `${resourceName} cannot be deleted without a valid ID.`
      );
    }

    await this.request(`${resourcePath}/remove`, {
      method: "POST",
      body: JSON.stringify({
        ".id": id
      })
    });
  }

  private assertTransportAllowed(): void {
    if (
      isTestEnvironment() &&
      !this.allowTestTransport
    ) {
      throw new Error(testTransportBlockedMessage);
    }
  }

  private async request(
    path: string,
    init: RequestInit
  ): Promise<Response> {
    this.assertTransportAllowed();

    const controller = new AbortController();
    const timeout = setTimeout(
      () => controller.abort(),
      this.timeoutMs
    );

    try {
      const response = await this.fetcher(`${this.baseUrl}${path}`, {
        ...init,
        headers: {
          Authorization: this.authorization,
          "Content-Type": "application/json",
          ...(init.headers ?? {})
        },
        signal: controller.signal
      });

      if (!response.ok) {
        throw new Error(
          `MikroTik API error: ${response.status} ${await response.text()}`
        );
      }

      return response;
    } catch (error) {
      if (error instanceof Error && error.name === "AbortError") {
        throw new Error("MikroTik API Timeout");
      }

      throw error;
    } finally {
      clearTimeout(timeout);
    }
  }
}
