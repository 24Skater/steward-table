import CatalogPage from "@/app/(storefront)/[churchSlug]/menu/[catalogId]/page";
import MenuListPage from "@/app/(storefront)/[churchSlug]/menu/page";
import { saleHasClosed } from "@/lib/orders/sale-window";
import { afterAll, describe, expect, it } from "vitest";
import { cleanUp, makeChurch, params, raw } from "./two-churches";

const hour = 3_600_000;

/** What the page does: the list's markup data, or the redirect or 404 it throws. */
async function outcome(page: Promise<unknown>) {
  try {
    return JSON.stringify(await page);
  } catch (err) {
    return (err as { digest?: string }).digest ?? String(err);
  }
}

describe.skipIf(!process.env.DATABASE_URL)("the menu and a sale's dates", () => {
  afterAll(cleanUp);

  it.each([
    ["closed an hour ago", { closesAt: new Date(Date.now() - hour) }],
    ["opening in an hour", { opensAt: new Date(Date.now() + hour) }],
  ])("does not offer a sale %s", async (_what, dates) => {
    const church = await makeChurch();
    await raw.catalog.update({ where: { id: church.catalogId }, data: dates });
    const at = { churchSlug: church.slug, catalogId: church.catalogId };

    const list = await outcome(MenuListPage(params({ churchSlug: church.slug })));
    expect(list).not.toContain(church.catalogId);
    const page = await outcome(
      CatalogPage({ params: Promise.resolve(at), searchParams: Promise.resolve({}) }),
    );
    expect(page).toContain("404");
  });

  it("offers a sale inside its dates", async () => {
    const church = await makeChurch();
    await raw.catalog.update({
      where: { id: church.catalogId },
      data: { opensAt: new Date(Date.now() - hour), closesAt: new Date(Date.now() + hour) },
    });

    const list = await outcome(MenuListPage(params({ churchSlug: church.slug })));

    expect(list).toContain(`/menu/${church.catalogId}`);
  });

  it("reads a closing time the way a form holds it", () => {
    expect(saleHasClosed("")).toBe(false);
    expect(saleHasClosed(null)).toBe(false);
    expect(saleHasClosed("2000-01-01T10:00")).toBe(true);
    expect(saleHasClosed("2999-01-01T10:00")).toBe(false);
  });
});
