import { db } from "@/lib/db";
import { PrismaClient } from "@prisma/client";
import type { NextRequest } from "next/server";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

describe.skipIf(!process.env.DATABASE_URL)("provisioning against a real database", () => {
  const raw = new PrismaClient();
  const tag = `p${Date.now()}`;
  const ids: string[] = [];
  const token = "stw_svc_table_integration";

  beforeAll(() => {
    process.env.PLATFORM_SERVICE_TOKEN = token;
  });

  afterAll(async () => {
    // Settings and kitchens go with the church.
    await raw.church.deleteMany({ where: { id: { in: ids } } });
    await raw.$disconnect();
    await db.$disconnect();
  });

  function newOrg() {
    const orgId = crypto.randomUUID();
    ids.push(orgId);
    return { orgId, slug: `${tag}-${ids.length}`, organizationName: "Test Church" };
  }

  async function provision(body: ReturnType<typeof newOrg>) {
    const { POST } = await import("@/app/api/internal/provision/route");
    const headers = { authorization: `Bearer ${token}` };
    const req = new Request("http://test/", {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    });
    return POST(req as NextRequest);
  }

  const kitchens = (churchId: string) => raw.kitchen.findMany({ where: { churchId } });

  it("creates the church with one default kitchen, however often it is called", async () => {
    const org = newOrg();

    expect((await provision(org)).status).toBe(201);
    expect((await provision(org)).status).toBe(200);

    expect(await kitchens(org.orgId)).toMatchObject([
      { name: "Main Kitchen", slug: "main", isDefault: true, deletedAt: null },
    ]);
  });

  it("gives an existing church with no kitchen one", async () => {
    const org = newOrg();
    await raw.church.create({ data: { id: org.orgId, slug: org.slug, name: "Older" } });

    const res = await provision(org);

    expect(await res.json()).toMatchObject({ created: false });
    expect(await kitchens(org.orgId)).toMatchObject([{ isDefault: true }]);
  });

  it("leaves an archived kitchen archived and adds none", async () => {
    const org = newOrg();
    await provision(org);
    const deletedAt = new Date();
    await raw.kitchen.updateMany({ where: { churchId: org.orgId }, data: { deletedAt } });

    expect((await provision(org)).status).toBe(200);

    expect(await kitchens(org.orgId)).toMatchObject([{ deletedAt }]);
  });

  const statuses = async (body: ReturnType<typeof newOrg>) =>
    (await Promise.all(Array.from({ length: 8 }, () => provision(body)))).map((res) => res.status);

  it("answers ready to identical calls that arrive together", async () => {
    const org = newOrg();

    const results = await statuses(org);

    expect(results.filter((status) => status === 201)).toHaveLength(1);
    expect(results.filter((status) => status === 200)).toHaveLength(7);
    expect(await kitchens(org.orgId)).toHaveLength(1);
  });

  it("adds one kitchen when calls for an older church arrive together", async () => {
    const org = newOrg();
    await raw.church.create({ data: { id: org.orgId, slug: org.slug, name: "Older" } });

    expect(await statuses(org)).toEqual(Array(8).fill(200));

    expect(await kitchens(org.orgId)).toHaveLength(1);
  });

  it("creates no church when its kitchen cannot be created", async () => {
    const org = newOrg();
    // A database rule that only this church's kitchen breaks.
    await raw.$executeRawUnsafe(
      `ALTER TABLE kitchens ADD CONSTRAINT it_no_kitchen CHECK ("churchId" <> '${org.orgId}') NOT VALID`,
    );

    try {
      await expect(provision(org)).rejects.toThrow();
    } finally {
      await raw.$executeRawUnsafe("ALTER TABLE kitchens DROP CONSTRAINT it_no_kitchen");
    }

    expect(await raw.church.findUnique({ where: { id: org.orgId } })).toBeNull();
  });
});
