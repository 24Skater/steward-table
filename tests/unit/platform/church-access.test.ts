import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import type { PlatformClient } from "@/lib/platform/client";
import { resetPlatformClient } from "@/lib/platform/entitlements";
import { NextRequest } from "next/server";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

// One person, three churches: the one the middleware checks, one that lost
// access and one that is read-only.
const mocks = vi.hoisted(() => ({
  resourceChurch: "home",
  writes: vi.fn(),
  getState: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({
  auth: async () => ({
    user: {
      id: "u1",
      email: "u1@example.org",
      memberships: ["home", "revoked", "readonly"].map((churchId) => ({
        id: churchId,
        churchId,
        roles: ["OWNER"],
        status: "ACTIVE",
      })),
    },
  }),
}));
vi.mock("@/lib/rbac/can", () => ({ can: async () => ({ allowed: true }) }));
vi.mock("@/lib/db", () => {
  const row = () => ({
    id: "r1",
    churchId: mocks.resourceChurch,
    status: "PENDING",
    email: "u1@example.org",
    expiresAt: new Date(Date.now() + 60_000),
  });
  const model = {
    findMany: async () => [],
    findFirst: async () => null,
    findUnique: async () => row(),
    create: mocks.writes,
    update: mocks.writes,
  };
  const db = {
    ministry: model,
    catalog: model,
    order: model,
    invitation: model,
    membership: model,
  };
  return {
    db: { ...db, $transaction: (run: (tx: typeof db) => unknown) => run(db) },
  };
});

import { GET as listCatalogs } from "@/app/api/catalogs/route";
import { POST as acceptInvite } from "@/app/api/invite/[token]/accept/route";
import { POST as addMinistry, GET as listMinistries } from "@/app/api/ministries/route";
import { POST as markReady } from "@/app/api/orders/[orderId]/ready/route";

const STATES: Record<string, string> = {
  home: "ACTIVE",
  revoked: "REVOKED",
  readonly: "READ_ONLY",
};

function request(url: string, body?: unknown) {
  return new NextRequest(`http://localhost${url}`, {
    method: body ? "POST" : "GET",
    body: body ? JSON.stringify(body) : undefined,
  });
}

const read = (churchId: string) => listMinistries(request(`/api/ministries?churchId=${churchId}`));
const write = (churchId: string) =>
  addMinistry(request("/api/ministries", { churchId, name: "Youth" }));
const ready = () =>
  markReady(request("/api/orders/r1/ready", {}), { params: Promise.resolve({ orderId: "r1" }) });
const accept = () =>
  acceptInvite(request("/api/invite/t/accept", {}), { params: Promise.resolve({ token: "t" }) });

async function refusal(res: Response) {
  return { status: res.status, body: await res.json() };
}
const refused = (reason: string) => ({
  status: 402,
  body: { error: "subscription_required", reason },
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.resourceChurch = "home";
  mocks.writes.mockResolvedValue({ id: "new" });
  mocks.getState.mockImplementation(async (orgId: string) => STATES[orgId]);
  resetPlatformClient({ getState: mocks.getState } as unknown as PlatformClient);
});
afterAll(() => resetPlatformClient(undefined));

describe("a church other than the one the middleware checked", () => {
  it("cannot be read or written once access is revoked", async () => {
    expect(await refusal(await read("revoked"))).toEqual(refused("revoked"));
    expect(await refusal(await write("revoked"))).toEqual(refused("revoked"));
    expect(mocks.writes).not.toHaveBeenCalled();
  });

  it("can be read but not written while read-only", async () => {
    expect((await read("readonly")).status).toBe(200);
    expect(await refusal(await write("readonly"))).toEqual(refused("read_only"));
    expect(mocks.writes).not.toHaveBeenCalled();
  });

  it("is checked when the church comes from the resource", async () => {
    mocks.resourceChurch = "readonly";
    expect(await refusal(await ready())).toEqual(refused("read_only"));
    expect(mocks.writes).not.toHaveBeenCalled();
  });

  it("cannot be joined by invitation", async () => {
    mocks.resourceChurch = "elsewhere-revoked";
    STATES["elsewhere-revoked"] = "REVOKED";
    expect(await refusal(await accept())).toEqual(refused("revoked"));
    expect(mocks.writes).not.toHaveBeenCalled();
  });

  it("has its catalogs listed only to its members, and only with access", async () => {
    const list = (id: string) => listCatalogs(request(`/api/catalogs?churchId=${id}`));
    expect((await list("someone-elses")).status).toBe(403);
    expect(await refusal(await list("revoked"))).toEqual(refused("revoked"));
    expect((await list("home")).status).toBe(200);
  });
});

describe("cost and self-hosting", () => {
  it("does not ask again about the church the middleware checked", async () => {
    expect((await write("home")).status).toBe(201);
    expect(mocks.getState).not.toHaveBeenCalled();
  });

  it("changes nothing without a console", async () => {
    resetPlatformClient(null);
    expect((await write("revoked")).status).toBe(201);
    expect((await read("readonly")).status).toBe(200);
  });
});

// A route that finds its own membership skips the church's entitlement.
describe("every API route", () => {
  const api = path.resolve(__dirname, "../../../app/api");
  const routes = (readdirSync(api, { recursive: true }) as string[])
    .map((file) => file.replaceAll("\\", "/"))
    .filter((file) => file.endsWith("route.ts"))
    .map((file) => ({ file, source: readFileSync(path.join(api, file), "utf8") }));

  // The one form the middleware already covers: the first active membership.
  const FIRST_ACTIVE =
    /session\.user\.memberships\?\.find\(\s*\([^)]*\)\s*=>\s*m\.status === "ACTIVE",?\s*\)/g;
  // These two do not act on a church named by the request.
  const OWN_LOOKUP = ["onboarding/route.ts", "notifications/route.ts"];

  it("looks a church's membership up through membershipFor", () => {
    expect(routes.length).toBeGreaterThan(80);
    const offenders = routes
      .filter(({ file }) => !OWN_LOOKUP.includes(file))
      .filter(({ source }) =>
        /memberships|resolveChurchMembership|getEffectiveRoles/.test(
          source
            .replace(/\/\/.*$/gm, "")
            .replace(FIRST_ACTIVE, "")
            .replaceAll("membershipFor(session.user.memberships,", ""),
        ),
      );
    expect(offenders.map(({ file }) => file)).toEqual([]);
  });

  // These look up somebody else (a driver, an invitee, the member being edited),
  // never the caller's right to make the request.
  const LOOKS_UP_ANOTHER_MEMBER = [
    "drivers/assign/route.ts",
    "invite/[token]/accept/route.ts",
    "orders/[orderId]/driver/route.ts",
    "settings/staff/route.ts",
    "team/invitations/route.ts",
    "team/members/[membershipId]/route.ts",
  ];

  it("does not query for a single membership of its own", () => {
    const offenders = routes
      .filter(({ file }) => !LOOKS_UP_ANOTHER_MEMBER.includes(file))
      .filter(({ source }) => /membership\.find(First|Unique)/.test(source));
    expect(offenders.map(({ file }) => file)).toEqual([]);
  });

  it("uses it wherever the request names the church", () => {
    const NAMES_CHURCH =
      /get\("churchId"\)|body\??\.churchId|\bchurchId,[^}]*\} = (body|parsed\.data)/;
    const offenders = routes
      .filter(({ source }) => NAMES_CHURCH.test(source))
      .filter(({ source }) => !source.includes("membershipFor("));
    expect(offenders.map(({ file }) => file)).toEqual([]);
  });
});
