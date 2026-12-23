import type { PlatformClient } from "@/lib/platform/client";
import { resetPlatformClient } from "@/lib/platform/entitlements";
import { RESERVED_ADDRESSES } from "@/lib/platform/request-gate";
import { NextRequest } from "next/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/auth", () => ({
  auth: async () => ({
    user: { id: "u1", memberships: [{ churchId: "lapsed", status: "ACTIVE", roles: ["OWNER"] }] },
  }),
}));

import { middleware } from "@/middleware";

const send = (path: string) =>
  middleware(new NextRequest(`http://localhost:3000${path}`, { method: "POST" }));

describe("somebody whose first church has lapsed", () => {
  beforeAll(() =>
    resetPlatformClient({ getState: async () => "REVOKED" } as unknown as PlatformClient),
  );
  afterAll(() => resetPlatformClient(undefined));

  it("can still reach the route that accepts an invitation", async () => {
    expect((await send("/api/invite/abc/accept")).status).toBe(200);
  });

  it("is still refused everywhere else", async () => {
    for (const path of ["/api/invite/abc", "/api/invite/abc/accept/more", "/api/team/members"]) {
      expect((await send(path)).status, path).toBe(402);
    }
  });
});

describe("addresses used by the app", () => {
  it.each(["invite", "onboarding", "billing"])("cannot be taken by a new church: %s", (name) => {
    expect(RESERVED_ADDRESSES).toContain(name);
  });
});
