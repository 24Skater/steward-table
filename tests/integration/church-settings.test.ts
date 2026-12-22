import { db } from "@/lib/db";
import { PrismaClient } from "@prisma/client";
import type { NextRequest } from "next/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

// Only the session is faked. The queries go through the real extended client to a
// real Postgres, because a mock accepts arguments that Prisma rejects.
const session = vi.hoisted(() => ({ value: null as unknown }));
vi.mock("@/lib/auth", () => ({ auth: async () => session.value }));

describe.skipIf(!process.env.DATABASE_URL)("church settings against a real database", () => {
  const raw = new PrismaClient();
  const tag = `it-${Date.now()}`;
  let churchId = "";
  let userId = "";

  beforeAll(async () => {
    const church = await raw.church.create({ data: { name: "Test Church", slug: tag } });
    const user = await raw.user.create({ data: { email: `${tag}@example.test` } });
    churchId = church.id;
    userId = user.id;
    session.value = {
      user: { id: userId, memberships: [{ churchId, roles: ["OWNER"], status: "ACTIVE" }] },
    };
  });

  afterAll(async () => {
    await raw.auditLog.deleteMany({ where: { churchId } });
    await raw.churchSettings.deleteMany({ where: { churchId } });
    await raw.church.delete({ where: { id: churchId } });
    await raw.user.delete({ where: { id: userId } });
    await raw.$disconnect();
    await db.$disconnect();
  });

  it("opens the settings page", async () => {
    const { default: Page } = await import("@/app/(dashboard)/settings/church/page");

    await expect(Page()).resolves.toBeTruthy();
  });

  it("saves the church profile and settings", async () => {
    const { PUT } = await import("@/app/api/settings/church/profile/route");
    const body = { name: "Renamed Church", slug: tag, timezone: "UTC", displayName: "Renamed" };

    const res = await PUT(
      new Request("http://test/", { method: "PUT", body: JSON.stringify(body) }) as NextRequest,
    );

    expect(res.status).toBe(200);
    expect(await raw.church.findUnique({ where: { id: churchId } })).toMatchObject({
      name: "Renamed Church",
    });
    expect(await raw.churchSettings.findUnique({ where: { churchId } })).toMatchObject({
      displayName: "Renamed",
    });
  });

  it("records an audit entry when permission is denied", async () => {
    const { can } = await import("@/lib/rbac/can");

    const result = await can("church.update", { userId, churchId, roles: [] });

    expect(result.allowed).toBe(false);
    expect(await raw.auditLog.count({ where: { churchId, actorId: userId } })).toBe(1);
  });
});
