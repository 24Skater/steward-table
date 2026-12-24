import { randomBytes } from "node:crypto";
import TakeOrdersPage from "@/app/(dashboard)/fundraisers/[catalogId]/take-orders/page";
import MenuPage from "@/app/(storefront)/[churchSlug]/menu/[catalogId]/page";
import { GET as catalogItems } from "@/app/api/catalogs/[catalogId]/items/route";
import { GET as fundraiser } from "@/app/api/fundraisers/[catalogId]/route";
import { GET as volunteerCatalog } from "@/app/api/v/[token]/catalog/route";
import { hashToken } from "@/lib/fundraisers/volunteer-links";
import { NextRequest } from "next/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  type Church,
  cleanUp,
  makeChurch,
  makeUser,
  params,
  raw,
  sessionFor,
} from "./two-churches";

const mocks = vi.hoisted(() => ({ session: null as unknown }));
vi.mock("@/lib/auth", () => ({ auth: async () => mocks.session }));

describe.skipIf(!process.env.DATABASE_URL)("archived items", () => {
  let church: Church;
  const token = randomBytes(32).toString("hex");

  beforeAll(async () => {
    church = await makeChurch();
    const owner = await makeUser("owner");
    await raw.membership.create({
      data: { userId: owner.id, churchId: church.churchId, roles: ["OWNER"] },
    });
    mocks.session = await sessionFor(owner.id);
    await raw.volunteerLink.create({
      data: {
        churchId: church.churchId,
        catalogId: church.catalogId,
        tokenHash: hashToken(token),
        createdById: owner.id,
        expiresAt: new Date(Date.now() + 60_000),
      },
    });
    for (const [name, deletedAt] of [
      ["Kept dish", null],
      ["Archived dish", new Date()],
    ] as const) {
      await raw.item.create({
        data: {
          churchId: church.churchId,
          name,
          defaultPrice: 1,
          deletedAt,
          catalogItems: { create: { catalogId: church.catalogId } },
        },
      });
    }
  });
  afterAll(async () => {
    await raw.volunteerLink.deleteMany({ where: { churchId: church.churchId } });
    await cleanUp();
  });

  const get = (path: string) => new NextRequest(`http://localhost:3000${path}`);
  const route = () => params({ catalogId: church.catalogId });

  it.each([
    [
      "the storefront menu",
      async () =>
        MenuPage({
          params: Promise.resolve({ churchSlug: church.slug, catalogId: church.catalogId }),
          searchParams: Promise.resolve({}),
        }),
    ],
    ["the take-orders page", async () => TakeOrdersPage(route())],
    [
      "the volunteer menu",
      async () => (await volunteerCatalog(get("/api/v/x/catalog"), params({ token }))).json(),
    ],
    [
      "the new-order list",
      async () => (await catalogItems(get("/api/catalogs/x/items"), route())).json(),
    ],
    [
      "a copied fundraiser",
      async () => (await fundraiser(get("/api/fundraisers/x"), route())).json(),
    ],
  ])("are left out of %s", async (_where, load) => {
    const shown = JSON.stringify(await load());

    expect(shown).toContain("Kept dish");
    expect(shown).not.toContain("Archived dish");
  });
});
