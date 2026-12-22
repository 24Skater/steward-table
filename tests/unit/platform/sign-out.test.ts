import { Sidebar } from "@/components/layout/sidebar";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({ usePathname: () => "/orders" }));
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
