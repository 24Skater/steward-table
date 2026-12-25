import KitchenLayout from "@/app/(kitchen)/layout";
import { CatalogList } from "@/components/catalog/catalog-list";
import { ReportsPage } from "@/components/reports/reports-page";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";

vi.mock("@/lib/auth", () => ({ auth: async () => ({ user: { id: "cook" } }) }));

const catalog = {
  id: "c1",
  name: "Fish fry",
  description: null,
  status: "OPEN",
  isActive: true,
  opensAt: null,
  closesAt: null,
  _count: { items: 1, orders: 0 },
};

const catalogList = (roles: string[]) =>
  renderToStaticMarkup(
    createElement(CatalogList, {
      initialCatalogs: [catalog],
      churchId: "church",
      roles: roles as never,
    }),
  );

const data = {
  totalOrders: 0,
  completedOrders: 0,
  totalRevenue: 0,
  statusBreakdown: [],
  topItems: [],
  byKitchen: [],
  channelBreakdown: [],
  ministries: [],
};

it("lets a cook sign out and reach their profile from the kitchen", async () => {
  const page = await KitchenLayout({ children: "tickets" });
  const html = renderToStaticMarkup(page);
  expect(html).toContain('href="/profile"');
  expect(html).toContain('href="/auth/signout?callbackUrl=/auth/sign-in"');
  expect(html).toContain("tickets");
});

it("offers the orders export only to those who may handle customers", () => {
  const reports = (canExport: boolean) =>
    renderToStaticMarkup(
      createElement(ReportsPage, { initialData: data as never, churchId: "church", canExport }),
    );
  expect(reports(false)).not.toContain("Export CSV");
  expect(reports(true)).toContain("Export CSV");
});

it("offers new fundraisers and catalogs only to roles that may create them", () => {
  const viewer = catalogList(["VIEWER"]);
  expect(viewer).not.toContain("New Fundraiser");
  expect(viewer).not.toContain("Duplicate as fundraiser");
  expect(viewer).not.toContain("New Catalog");

  const staff = catalogList(["STAFF"]);
  expect(staff).toContain("New Fundraiser");
  expect(staff).toContain("Duplicate as fundraiser");
  // Cloning into a catalog, like any new catalog, is for administrators.
  expect(staff).not.toContain("New Catalog");

  expect(catalogList(["OWNER"])).toContain("New Catalog");
});
