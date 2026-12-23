import { existsSync, readdirSync } from "node:fs";
import path from "node:path";
import type { PlatformClient } from "@/lib/platform/client";
import { resetPlatformClient } from "@/lib/platform/entitlements";
import { gateFor } from "@/lib/platform/request-gate";
import { NextRequest } from "next/server";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  session: null as unknown,
  createKitchen: vi.fn(),
}));
vi.mock("@/lib/auth", () => ({ auth: async () => mocks.session }));
vi.mock("@/lib/db", () => ({
  db: { kitchen: { findMany: async () => [], create: mocks.createKitchen } },
}));
vi.mock("@/lib/rbac/can", () => ({ can: async () => ({ allowed: true }) }));
vi.mock("next/cache", () => ({ revalidatePath: () => {} }));

import { createKitchen } from "@/app/(dashboard)/kitchens/actions";
import { middleware } from "@/middleware";

const APP = path.resolve(__dirname, "../../../app");
const STAFF_GROUPS = ["(dashboard)", "(driver)", "(kitchen)"];
const STOREFRONT = path.join(APP, "(storefront)", "[churchSlug]");

/** The URL of every page under a folder, with route parameters filled in. */
function pageUrls(root: string): string[] {
  return (readdirSync(root, { recursive: true }) as string[])
    .map((file) => file.replaceAll("\\", "/"))
    .filter((file) => /(^|\/)page\.tsx$/.test(file))
    .map((file) => `/${file.replace(/\/?page\.tsx$/, "").replace(/\[[^\]]+\]/g, "x1")}`);
}

function membership(churchId: string, status = "ACTIVE") {
  return { id: churchId, churchId, roles: ["OWNER"], status };
}

function signIn(...memberships: ReturnType<typeof membership>[]) {
  mocks.session = { user: { id: "u1", memberships } };
}

function hostedChurches(states: Record<string, string>) {
  resetPlatformClient({
    getState: async (orgId: string) => states[orgId],
  } as unknown as PlatformClient);
}

function send(url: string, method = "GET", headers: Record<string, string> = {}) {
  return middleware(new NextRequest(`http://localhost:3000${url}`, { method, headers }));
}

const action = (url: string) => send(url, "POST", { "next-action": "abc" });

beforeEach(() => {
  vi.clearAllMocks();
  resetPlatformClient(null);
  signIn(membership("church"));
});
afterAll(() => resetPlatformClient(undefined));

describe("every staff page on disk", () => {
  const urls = STAFF_GROUPS.flatMap((group) => pageUrls(path.join(APP, group)));

  it("is gated", () => {
    expect(urls.length).toBeGreaterThan(30);
    // "/" is app/page.tsx, a public redirect to sign-in (see the next test).
    const open = urls.filter((url) => url !== "/" && gateFor(url).gate !== "session-required");
    expect(open).toEqual([]);
  });

  it("leaves / public, which app/page.tsx answers", () => {
    expect(existsSync(path.join(APP, "page.tsx"))).toBe(true);
    expect(gateFor("/").gate).toBe("none");
  });

  it("belongs to a route group this test knows about", () => {
    const groups = readdirSync(APP).filter((name) => name.startsWith("("));
    expect(groups.sort()).toEqual([...STAFF_GROUPS, "(storefront)"].sort());
  });
});

describe("a church whose address is also the name of a staff section", () => {
  const sections = [
    "menu",
    "modifier-groups",
    "fundraisers",
    "kitchens",
    "team",
    "deliveries",
    "profile",
  ];

  it("keeps its storefront open to customers", () => {
    const storefront = pageUrls(STOREFRONT).filter((url) => url !== "/");
    const shut = sections
      .flatMap((slug) => storefront.map((url) => `/${slug}${url}`))
      .filter((url) => gateFor(url).gate !== "none");
    expect(shut).toEqual([]);
  });
});

describe("a church with no access", () => {
  it.each(["/menu", "/fundraisers/new", "/kitchens", "/team", "/d/history", "/profile"])(
    "is sent to billing from %s",
    async (url) => {
      hostedChurches({ church: "REVOKED" });
      const res = await send(url);
      expect(res.headers.get("location")).toContain("/billing/required?reason=revoked");
    },
  );

  it.each([
    ["READ_ONLY", "read-only"],
    ["REVOKED", "has ended"],
    [undefined, "not part of"],
  ])("has a server action refused in plain words when %s", async (state, words) => {
    hostedChurches(state ? { church: state } : {});
    const res = await action("/kitchens");
    expect(res.status).toBe(402);
    // Next's client shows the body only for exactly this content type.
    expect(res.headers.get("content-type")).toBe("text/plain");
    expect(await res.text()).toContain(words);
  });

  it("can still read its pages when read-only", async () => {
    hostedChurches({ church: "READ_ONLY" });
    const res = await send("/kitchens");
    expect(res.status).toBe(200);
    expect(res.headers.get("x-entitlement-read-only")).toBe("1");
  });

  it("cannot change kitchens by posting the action somewhere ungated", async () => {
    hostedChurches({ church: "READ_ONLY" });
    await expect(createKitchen("Bakery")).rejects.toThrow("read-only");
    expect(mocks.createKitchen).not.toHaveBeenCalled();
  });
});

describe("a visitor who is not signed in", () => {
  it.each(["/menu", "/kitchens", "/team", "/d", "/settings"])(
    "is sent from %s to sign in and back",
    async (url) => {
      mocks.session = null;
      const location = new URL((await send(url)).headers.get("location") ?? "");
      expect(location.pathname).toBe("/auth/sign-in");
      expect(location.searchParams.get("callbackUrl")).toBe(`http://localhost:3000${url}`);
    },
  );
});

describe("which church is checked", () => {
  it("is the first active membership, as on the pages", async () => {
    signIn(membership("old", "DEACTIVATED"), membership("church"));
    hostedChurches({ old: "ACTIVE", church: "REVOKED" });
    const res = await send("/menu");
    expect(res.headers.get("location")).toContain("reason=revoked");
  });
});

describe("with no console configured", () => {
  it("lets a signed-in user read and change every staff page", async () => {
    for (const url of ["/menu", "/kitchens", "/team", "/d", "/kitchen", "/settings"]) {
      for (const res of [await send(url), await action(url)]) {
        expect(res.status, url).toBe(200);
        expect(res.headers.get("x-entitlement-read-only"), url).toBeNull();
      }
    }
  });

  it("changes kitchens", async () => {
    await createKitchen("Bakery");
    expect(mocks.createKitchen).toHaveBeenCalled();
  });

  it("leaves a colliding storefront open to a visitor who is not signed in", async () => {
    mocks.session = null;
    const res = await send("/menu/menu");
    expect(res.status).toBe(200);
    expect(res.headers.get("location")).toBeNull();
  });
});
