import DriverLayout from "@/app/(driver)/layout";
import BillingRequiredPage from "@/app/billing/required/page";
import { Sidebar } from "@/components/layout/sidebar";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

const SIGN_OUT = 'href="/auth/signout?callbackUrl=/auth/sign-in"';

vi.mock("next/navigation", () => ({ usePathname: () => "/orders" }));
vi.mock("@/lib/auth", () => ({
  auth: async () => ({ user: { id: "u1", memberships: [{ churchId: "c", status: "ACTIVE" }] } }),
}));
vi.mock("@/lib/db", () => ({ db: { church: { findUnique: async () => ({ name: "Grace" }) } } }));
vi.mock("@/lib/auth/actions", () => ({ signOutAction: async () => {} }));
vi.mock("@/components/layout/notification-bell", () => ({ NotificationBell: () => null }));

// A read-only church's POSTs to a page are refused, and a server action is one.
describe("signing out", () => {
  const render = (hosted: boolean) => renderToStaticMarkup(createElement(Sidebar, { hosted }));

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
