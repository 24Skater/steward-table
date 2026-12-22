import { readdirSync } from "node:fs";
import path from "node:path";
import { resetPlatformClient } from "@/lib/platform/entitlements";
import { RESERVED_ADDRESSES } from "@/lib/platform/request-gate";
import type { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  slug: "grace",
  memberships: [] as unknown[],
  writes: vi.fn(),
}));

vi.mock("@/lib/auth", () => ({
  auth: async () => ({ user: { id: "u1", memberships: mocks.memberships } }),
}));
vi.mock("@/lib/rbac/can", () => ({ can: async () => ({ allowed: true }) }));
vi.mock("@/lib/db", () => {
  const church = {
    // The address is free; a lookup by id returns the church being edited.
    findUnique: async ({ where }: { where: { id?: string } }) =>
      where.id ? { id: "c1", slug: mocks.slug } : null,
    create: mocks.writes,
    update: mocks.writes,
  };
  const other = { create: mocks.writes, update: mocks.writes, upsert: mocks.writes };
  const db = {
    church,
    churchSettings: other,
    membership: other,
    orderCounter: other,
    kitchen: other,
    user: other,
  };
  return {
    db: {
      ...db,
      $transaction: async (work: unknown) =>
        typeof work === "function" ? work(db) : Promise.all(work as unknown[]),
    },
  };
});

import { POST as createFromApi } from "@/app/api/onboarding/church/route";
import { POST as onboard } from "@/app/api/onboarding/route";
import { PUT as saveProfile } from "@/app/api/settings/church/profile/route";

function request(body: unknown, method = "POST") {
  return new Request("http://test/", { method, body: JSON.stringify(body) }) as NextRequest;
}

const create = [
  (slug: string) => onboard(request({ churchName: "G", displayName: "P", timezone: "UTC", slug })),
  (slug: string) => createFromApi(request({ name: "G", slug })),
];
const save = (slug: string) => saveProfile(request({ name: "G", slug, timezone: "UTC" }, "PUT"));

beforeEach(() => {
  vi.clearAllMocks();
  mocks.slug = "grace";
  mocks.memberships = [];
  mocks.writes.mockResolvedValue({ id: "c1", slug: "grace" });
  resetPlatformClient(null);
});

describe("an address the app itself uses", () => {
  it("covers every staff section on disk", () => {
    const app = path.resolve(__dirname, "../../../app");
    const sections = ["(dashboard)", "(driver)", "(kitchen)"].flatMap((group) =>
      readdirSync(path.join(app, group), { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name),
    );
    expect(RESERVED_ADDRESSES).toEqual(expect.arrayContaining([...sections, "api", "auth"]));
  });

  it.each(["orders", "kitchens", "team", "menu", "api"])(
    "cannot be taken by a new church: %s",
    async (slug) => {
      for (const attempt of create) {
        const res = await attempt(slug);
        expect(res.status).toBeGreaterThanOrEqual(400);
        expect((await res.json()).error).toContain("used by the app itself");
      }
      expect(mocks.writes).not.toHaveBeenCalled();
    },
  );

  it("cannot be moved to in settings", async () => {
    mocks.memberships = [{ churchId: "c1", roles: ["OWNER"], status: "ACTIVE" }];

    const res = await save("team");

    expect(res.status).toBe(422);
    expect((await res.json()).error).toContain("used by the app itself");
    expect(mocks.writes).not.toHaveBeenCalled();
  });

  it("is kept by a church that already has it", async () => {
    mocks.memberships = [{ churchId: "c1", roles: ["OWNER"], status: "ACTIVE" }];
    mocks.slug = "team";

    expect((await save("team")).status).toBe(200);
  });

  it("does not stop an ordinary address", async () => {
    for (const attempt of create) expect((await attempt("grace-chapel")).status).toBe(201);
  });
});
