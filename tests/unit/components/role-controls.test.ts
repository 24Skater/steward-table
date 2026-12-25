import DriverLayout from "@/app/(driver)/layout";
import KitchenLayout from "@/app/(kitchen)/layout";
import { CatalogList } from "@/components/catalog/catalog-list";
import { ReportsPage } from "@/components/reports/reports-page";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";

vi.mock("@/lib/auth", () => ({
  auth: async () => ({ user: { id: "u", memberships: [{ status: "ACTIVE", churchId: "c" }] } }),
}));
vi.mock("@/lib/db", () => ({ db: { church: { findUnique: async () => ({ name: "Grace" }) } } }));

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

it("offers staff no longer range than today", () => {
  const reports = (todayOnly: boolean) =>
    renderToStaticMarkup(
      createElement(ReportsPage, {
        initialData: data as never,
        churchId: "church",
        canExport: false,
        todayOnly,
      }),
    );
  expect(reports(true)).not.toContain("This Week");
  expect(reports(false)).toContain("This Week");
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

it("lets a driver reach their profile", async () => {
  const html = renderToStaticMarkup(await DriverLayout({ children: "stops" }));
  expect(html).toContain('href="/profile"');
});

it("lets only administrators change or remove a catalog", () => {
  const staff = catalogList(["STAFF"]);
  for (const control of ['aria-label="Edit"', 'aria-label="Delete"', ">Close<"]) {
    expect(staff).not.toContain(control);
    expect(catalogList(["ADMIN"])).toContain(control);
  }
});

it("shows a sale's times on the church's clock", () => {
  const html = renderToStaticMarkup(
    createElement(CatalogList, {
      initialCatalogs: [{ ...catalog, closesAt: new Date("2030-06-01T09:00:00Z") }],
      churchId: "church",
      roles: ["ADMIN"],
      timeZone: "Asia/Tokyo",
    }),
  );
  expect(html).toContain("6/1/30, 6:00 PM");
});
