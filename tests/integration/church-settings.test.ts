import { db } from "@/lib/db";
import type { PlatformClient } from "@/lib/platform/client";
import { resetPlatformClient } from "@/lib/platform/entitlements";
import { PrismaClient } from "@prisma/client";
import type { NextRequest } from "next/server";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// Only the session is faked. The queries go through the real extended client to a
// real Postgres, because a mock accepts arguments that Prisma rejects.
const session = vi.hoisted(() => ({ value: null as unknown }));
vi.mock("@/lib/auth", () => ({ auth: async () => session.value }));
vi.mock("@/components/layout/top-bar", () => ({ TopBar: () => null }));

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

  // Self-hosted unless a test says otherwise.
  beforeEach(() => resetPlatformClient(null));
  const beHosted = () => resetPlatformClient({} as PlatformClient);

  async function save(changes: Record<string, unknown>) {
    const { PUT } = await import("@/app/api/settings/church/profile/route");
    const body = { name: "Renamed Church", slug: tag, timezone: "UTC", ...changes };
    return PUT(
      new Request("http://test/", { method: "PUT", body: JSON.stringify(body) }) as NextRequest,
    );
  }

  const stored = async () => ({
    church: await raw.church.findUnique({ where: { id: churchId } }),
    settings: await raw.churchSettings.findUnique({ where: { churchId } }),
  });

  async function renderPage() {
    const { default: Page } = await import("@/app/(dashboard)/settings/church/page");
    return renderToStaticMarkup(await Page());
  }

  afterAll(async () => {
    await raw.auditLog.deleteMany({ where: { churchId } });
    await raw.churchSettings.deleteMany({ where: { churchId } });
    await raw.church.delete({ where: { id: churchId } });
    await raw.user.delete({ where: { id: userId } });
    await raw.$disconnect();
    await db.$disconnect();
  });

  it("opens the settings page with an address that can be changed", async () => {
    const html = await renderPage();

    expect(html).toContain("Test Church");
    expect(html).not.toContain("readOnly");
  });

  it("shows the address as read-only when a console owns it", async () => {
    beHosted();

    const html = await renderPage();

    expect(html).toContain("readOnly");
    expect(html).toContain("chosen at signup and cannot be changed here");
  });

  it("saves the church profile and settings", async () => {
    const res = await save({ displayName: "Renamed" });

    expect(res.status).toBe(200);
    expect(await stored()).toMatchObject({
      church: { name: "Renamed Church" },
      settings: { displayName: "Renamed" },
    });
  });

  it("refuses a new address when a console owns it, and saves nothing", async () => {
    beHosted();
    const before = await stored();

    const res = await save({ slug: `${tag}-new`, name: "Nope", displayName: "Nope" });

    expect(res.status).toBe(409);
    expect((await res.json()).error).toContain("cannot be changed here");
    expect(await stored()).toEqual(before);
  });

  it("saves other settings when a console owns the unchanged address", async () => {
    beHosted();

    const res = await save({ displayName: "Hosted" });

    expect(res.status).toBe(200);
    expect((await stored()).settings?.displayName).toBe("Hosted");
  });

  it("refuses an address another church uses, and saves nothing", async () => {
    const other = await raw.church.create({ data: { name: "Other", slug: `${tag}-taken` } });
    const before = await stored();

    const res = await save({ slug: other.slug, name: "Nope", displayName: "Nope" });
    await raw.church.delete({ where: { id: other.id } });

    expect(res.status).toBe(409);
    expect((await res.json()).error).toBe("That URL is already taken");
    expect(await stored()).toEqual(before);
  });

  it("saves a new address when self-hosted", async () => {
    const res = await save({ slug: `${tag}-moved` });

    expect(res.status).toBe(200);
    expect((await stored()).church?.slug).toBe(`${tag}-moved`);
  });

  it("applies the format rule only to an address that changes", async () => {
    const unusual = `Old_${tag}`;
    await raw.church.update({ where: { id: churchId }, data: { slug: unusual } });

    expect((await save({ slug: unusual })).status).toBe(200);
    expect((await save({ slug: "Not_Allowed" })).status).toBe(422);
  });

  it("records an audit entry when permission is denied", async () => {
    const { can } = await import("@/lib/rbac/can");

    const result = await can("church.update", { userId, churchId, roles: [] });

    expect(result.allowed).toBe(false);
    expect(await raw.auditLog.count({ where: { churchId, actorId: userId } })).toBe(1);
  });
});
