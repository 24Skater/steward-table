import type { PlatformClient } from "@/lib/platform/client";
import { resetPlatformClient } from "@/lib/platform/entitlements";
import { middleware } from "@/middleware";
import { NextRequest } from "next/server";
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ session: null as unknown }));
vi.mock("@/lib/auth", () => ({ auth: async () => mocks.session }));

// {address}.{app host}; the app host is localhost:3000 when no root domain is set.
function send(slug: string, path: string, method = "GET") {
  const host = `${slug}.localhost:3000`;
  return middleware(new NextRequest(`http://${host}${path}`, { method, headers: { host } }));
}

const rewrittenTo = (res: Response) =>
  new URL(res.headers.get("x-middleware-rewrite") ?? "http://none/none").pathname;

beforeEach(() => {
  mocks.session = null;
  resetPlatformClient({ getState: async () => "REVOKED" } as unknown as PlatformClient);
});
afterAll(() => resetPlatformClient(undefined));

describe("a host that spells a staff page or an API route", () => {
  it.each([
    ["customers", "/"],
    ["team", "/"],
    ["settings", "/staff"],
    ["orders", "/menu"],
    ["kitchen", "/print"],
    ["d", "/history"],
    ["api", "/ministries"],
    ["api", "/internal/provision"],
    ["auth", "/session"],
    ["billing", "/required"],
  ])("is not found: %s%s", async (slug, path) => {
    for (const method of ["GET", "POST"]) {
      const res = await send(slug, path, method);
      expect(res.status).toBe(404);
      expect(res.headers.get("x-middleware-rewrite")).toBeNull();
    }
  });
});

describe("a real storefront", () => {
  it.each(["/menu", "/cart", "/checkout/success", "/order/o1"])(
    "is rewritten to the church: %s",
    async (path) => {
      expect(rewrittenTo(await send("grace", path))).toBe(`/grace${path}`);
    },
  );

  it("is rewritten from its root", async () => {
    expect(rewrittenTo(await send("grace", "/"))).toBe("/grace");
  });

  it("stays open to a signed-in customer of a church with no access", async () => {
    mocks.session = { user: { id: "u1", memberships: [] } };
    expect(rewrittenTo(await send("grace", "/menu"))).toBe("/grace/menu");
  });

  it("works for an address that is also a shared staff name", async () => {
    expect(rewrittenTo(await send("team", "/menu"))).toBe("/team/menu");
  });

  it.each(["/auth/sign-in", "/billing/required", "/logo.png"])(
    "leaves %s unrewritten",
    async (path) => {
      const res = await send("grace", path);
      expect(res.status).toBe(200);
      expect(res.headers.get("x-middleware-rewrite")).toBeNull();
    },
  );
});
