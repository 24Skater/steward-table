import DashboardLayout from "@/app/(dashboard)/layout";
import DriverLayout from "@/app/(driver)/layout";
import BillingRequiredPage from "@/app/billing/required/page";
import { Sidebar } from "@/components/layout/sidebar";
import type { PlatformClient } from "@/lib/platform/client";
import { resetPlatformClient } from "@/lib/platform/entitlements";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

const SIGN_OUT = 'href="/auth/signout?callbackUrl=/auth/sign-in"';

vi.mock("next/navigation", () => ({ usePathname: () => "/orders" }));
vi.mock("@/lib/auth", () => ({
  auth: async () => ({
    user: { id: "u1", memberships: [{ churchId: "c", status: "ACTIVE", roles: ["OWNER"] }] },
  }),
}));
vi.mock("@/lib/db", () => ({ db: { church: { findUnique: async () => ({ name: "Grace" }) } } }));
vi.mock("@/lib/auth/actions", () => ({ signOutAction: async () => {} }));
vi.mock("@/components/layout/notification-bell", () => ({ NotificationBell: () => null }));
vi.mock("@/components/layout/command-palette", () => ({ CommandPalette: () => null }));

// A read-only church's POSTs to a page are refused, and a server action is one.
describe("signing out", () => {
  const render = (hosted: boolean) =>
    renderToStaticMarkup(createElement(Sidebar, { roles: [], hosted }));

  it("goes to the sign-in routes, which the gate leaves alone, when a console is configured", () => {
    const html = render(true);
    expect(html).toContain('href="/auth/signout?callbackUrl=/auth/sign-in"');
    expect(html).not.toContain("<form");
  });

  it("is unchanged without a console", () => {
    expect(render(false)).toContain("<form");
  });
});

describe("sign out elsewhere", () => {
  // Every page with the sidebar sends a revoked church here.
  it("is offered on the billing page", async () => {
    const page = await BillingRequiredPage({
      searchParams: Promise.resolve({ reason: "revoked" }),
    });
    expect(renderToStaticMarkup(page)).toContain(SIGN_OUT);
  });

  it("points a driver at the sign-in routes", async () => {
    expect(renderToStaticMarkup(await DriverLayout({ children: null }))).toContain(SIGN_OUT);
  });
});

describe("the dashboard layout", () => {
  const render = async () => renderToStaticMarkup(await DashboardLayout({ children: null }));

  it("tells the sidebar whether a console is configured", async () => {
    resetPlatformClient({} as PlatformClient);
    expect(await render()).toContain(SIGN_OUT);

    resetPlatformClient(null);
    expect(await render()).toContain("<form");
  });
});
