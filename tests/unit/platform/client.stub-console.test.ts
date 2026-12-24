// @vitest-environment node
import { createPublicKey, generateKeyPairSync, randomUUID } from "node:crypto";
import { type ServerResponse, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { PlatformClient, PlatformUnavailableError } from "@/lib/platform/client";
import { SignJWT, exportJWK, importPKCS8 } from "jose";
import { afterEach, describe, expect, it, vi } from "vitest";

const ORG_ID = "0a4c2b8e-5f1d-4a2b-9c3e-7d8f1a2b3c4d";
const HOUR = 60 * 60 * 1000;

type Mode = "ok" | "hang" | "stall" | "empty" | "error";

let close: (() => void) | undefined;
afterEach(() => close?.());

/** A real console on 127.0.0.1 that can hang, stall a body, or answer for another church. */
async function stubConsole() {
  const { privateKey } = generateKeyPairSync("ed25519");
  const pem = privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  const jwk = { ...(await exportJWK(createPublicKey(pem))), kid: "k", alg: "EdDSA" };
  const state = {
    token: "ok" as Mode,
    jwks: "ok" as Mode,
    orgId: ORG_ID,
    product: "ACTIVE",
    calls: 0,
    closed: 0,
    now: Date.now(),
  };
  let url = "";

  const answer = async (res: ServerResponse, mode: Mode, body: () => Promise<unknown>) => {
    if (mode === "hang") return;
    if (mode === "error") {
      // A body that never ends: only the client can close this one.
      res.on("close", () => {
        state.closed += 1;
      });
      return void res.writeHead(503).write("{");
    }
    res.writeHead(200, { "content-type": "application/json" });
    if (mode === "stall") return void res.write("{");
    res.end(JSON.stringify(mode === "empty" ? {} : await body()));
  };

  const server = createServer((req, res) => {
    if (req.url === "/.well-known/jwks.json") {
      return void answer(res, state.jwks, async () => ({ keys: [jwk] }));
    }
    state.calls += 1;
    void answer(res, state.token, async () => {
      const token = await new SignJWT({
        org: { id: state.orgId, slug: "grace", status: "ACTIVE" },
        entitlements: { app: { state: state.product, limits: {}, expiresAt: null } },
      })
        .setProtectedHeader({ alg: "EdDSA", kid: "k" })
        .setIssuer(url)
        .setAudience("steward-apps")
        .setExpirationTime(Math.floor(state.now / 1000) + 300)
        .sign(await importPKCS8(pem, "EdDSA"));
      return { token, issuer: url };
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  close = () => {
    server.closeAllConnections();
    server.close();
  };

  const warnings: string[] = [];
  const client = new PlatformClient({
    consoleUrl: url,
    serviceToken: "stw_svc_test",
    now: () => state.now,
    requestTimeoutMs: 200,
    onWarning: (message) => warnings.push(message),
  });
  return { state, client, warnings };
}

const unavailable = PlatformUnavailableError;

describe("a console that hangs", () => {
  it("is not asked again for 30 seconds, with nothing cached", async () => {
    const { state, client } = await stubConsole();
    state.token = "hang";

    await expect(client.getState(ORG_ID, "app")).rejects.toThrow(unavailable);
    state.now += 29_000;
    await expect(client.getState(ORG_ID, "app")).rejects.toThrow(unavailable);
    expect(state.calls).toBe(1);

    state.now += 2_000;
    await expect(client.getState(ORG_ID, "app")).rejects.toThrow(unavailable);
    expect(state.calls).toBe(2);
  });

  it("serves the cache at once, and still counts 24h from the last success", async () => {
    const { state, client } = await stubConsole();
    await client.getSnapshot(ORG_ID);
    state.token = "hang";

    state.now += 24 * HOUR - 10_000;
    expect((await client.getSnapshot(ORG_ID)).degraded).toBe(false);
    state.now += 5_000;
    expect((await client.getSnapshot(ORG_ID)).stale).toBe(true);
    state.now += 10_000;
    expect((await client.getSnapshot(ORG_ID)).degraded).toBe(true);
    expect(state.calls).toBe(2);
  });

  it("never turns a cached refusal into access", async () => {
    const { state, client } = await stubConsole();
    state.product = "REVOKED";
    await client.getSnapshot(ORG_ID);
    state.token = "hang";

    for (const later of [2 * HOUR, 48 * HOUR]) {
      state.now += later;
      expect(await client.getState(ORG_ID, "app")).toBe("REVOKED");
    }
  });
});

describe("a body that stalls after the headers", () => {
  it("is cut off by the request timeout", async () => {
    const { state, client } = await stubConsole();
    state.token = "stall";

    await expect(client.getState(ORG_ID, "app")).rejects.toThrow(unavailable);
  }, 2_000);

  it("from the key endpoint leaves the keys already held in use", async () => {
    const { state, client } = await stubConsole();
    await client.getSnapshot(ORG_ID);
    state.jwks = "stall";
    state.now += 25 * HOUR;

    expect((await client.getSnapshot(ORG_ID)).stale).toBe(false);
  }, 2_000);
});

describe("a validly signed token for another church", () => {
  it("is refused when nothing is cached", async () => {
    const { state, client } = await stubConsole();
    state.orgId = randomUUID();

    await expect(client.getState(ORG_ID, "app")).rejects.toThrow(unavailable);
  });

  it("does not replace a cached refusal", async () => {
    const { state, client } = await stubConsole();
    state.product = "REVOKED";
    await client.getSnapshot(ORG_ID);
    state.orgId = randomUUID();
    state.product = "ACTIVE";
    state.now += 61_000;

    expect(await client.getState(ORG_ID, "app")).toBe("REVOKED");
  });
});

describe("a key endpoint that answers 200 without keys", () => {
  it("leaves the keys already held in use", async () => {
    const { state, client } = await stubConsole();
    await client.getSnapshot(ORG_ID);
    state.jwks = "empty";
    state.now += 25 * HOUR;

    expect((await client.getSnapshot(ORG_ID)).stale).toBe(false);
  });

  it("is asked again at the next refresh when no keys are held", async () => {
    const { state, client } = await stubConsole();
    state.jwks = "empty";
    await expect(client.getState(ORG_ID, "app")).rejects.toThrow(unavailable);
    state.jwks = "ok";
    state.now += 31_000;

    expect(await client.getState(ORG_ID, "app")).toBe("ACTIVE");
  });
});

describe("an error answer", () => {
  it("does not leave its connection open", async () => {
    const { state, client } = await stubConsole();
    state.token = "error";

    await expect(client.getState(ORG_ID, "app")).rejects.toThrow(unavailable);
    await vi.waitFor(() => expect(state.closed).toBe(1));
  });
});

describe("a failure for one church", () => {
  it("does not hold back another", async () => {
    const { state, client } = await stubConsole();
    state.token = "error";
    await expect(client.getState(ORG_ID, "app")).rejects.toThrow(unavailable);
    state.token = "ok";
    state.orgId = randomUUID();

    expect(await client.getState(state.orgId, "app")).toBe("ACTIVE");
  });
});

describe("the warning when a cached answer stands in", () => {
  it("is given once per failed refresh, not on each request during the wait", async () => {
    const { state, client, warnings } = await stubConsole();
    await client.getSnapshot(ORG_ID);
    state.token = "error";
    state.now += 2 * HOUR;

    await client.getSnapshot(ORG_ID);
    await client.getSnapshot(ORG_ID);
    expect(warnings).toHaveLength(1);
  });

  it("says read-only only once the fail-open window has passed", async () => {
    const { state, client, warnings } = await stubConsole();
    await client.getSnapshot(ORG_ID);
    state.token = "error";

    state.now += 2 * HOUR;
    await client.getSnapshot(ORG_ID);
    expect(warnings.at(-1)).not.toMatch(/read-only/);

    state.now += 23 * HOUR;
    await client.getSnapshot(ORG_ID);
    expect(warnings.at(-1)).toMatch(/now read-only/);
  });
});
