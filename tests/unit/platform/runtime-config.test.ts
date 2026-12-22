import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: () => {} }) }));

const NAMES = ["PLATFORM_ROOT_DOMAIN", "APP_URL", "PLATFORM_CONSOLE_URL"];

beforeEach(() => {
  vi.resetModules();
  for (const name of NAMES) {
    vi.stubEnv(name, "");
    vi.stubEnv(`NEXT_PUBLIC_${name}`, "");
  }
});

afterEach(() => {
  vi.unstubAllEnvs();
});

const domain = () => import("@/lib/platform-domain");

describe("run-time address configuration", () => {
  it("reads the plain names", async () => {
    vi.stubEnv("PLATFORM_ROOT_DOMAIN", "one.example");
    vi.stubEnv("APP_URL", "https://tunnel.example");
    const { PLATFORM_ROOT_DOMAIN, appBaseUrl, extractTenantSlug } = await domain();
    expect(PLATFORM_ROOT_DOMAIN).toBe("one.example");
    expect(appBaseUrl()).toBe("https://tunnel.example");
    expect(extractTenantSlug("grace.table.one.example")).toBe("grace");
  });

  it("prefers the plain names over the NEXT_PUBLIC_ ones", async () => {
    vi.stubEnv("NEXT_PUBLIC_PLATFORM_ROOT_DOMAIN", "old.example");
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://old.example");
    vi.stubEnv("PLATFORM_ROOT_DOMAIN", "new.example");
    vi.stubEnv("APP_URL", "https://new.example");
    const { PLATFORM_ROOT_DOMAIN, appBaseUrl } = await domain();
    expect(PLATFORM_ROOT_DOMAIN).toBe("new.example");
    expect(appBaseUrl()).toBe("https://new.example");
  });

  it("still honours the NEXT_PUBLIC_ names on their own", async () => {
    vi.stubEnv("NEXT_PUBLIC_PLATFORM_ROOT_DOMAIN", "old.example");
    vi.stubEnv("NEXT_PUBLIC_APP_URL", "https://preview.old.example");
    const { PLATFORM_ROOT_DOMAIN, appBaseUrl } = await domain();
    expect(PLATFORM_ROOT_DOMAIN).toBe("old.example");
    expect(appBaseUrl()).toBe("https://preview.old.example");
  });

  it("derives the address when nothing is set, empty values included", async () => {
    const { PLATFORM_ROOT_DOMAIN, appBaseUrl } = await domain();
    expect(PLATFORM_ROOT_DOMAIN).toBe("localhost:3000");
    expect(appBaseUrl()).toBe("http://localhost:3000");
  });
});

async function billingPage(): Promise<string> {
  const { default: Page } = await import("@/app/billing/required/page");
  return renderToStaticMarkup(await Page({ searchParams: Promise.resolve({}) }));
}

describe("billing page console link", () => {
  it("follows PLATFORM_CONSOLE_URL", async () => {
    vi.stubEnv("NEXT_PUBLIC_PLATFORM_CONSOLE_URL", "https://old-console.example");
    vi.stubEnv("PLATFORM_CONSOLE_URL", "https://console.example");
    expect(await billingPage()).toContain('href="https://console.example/billing"');
  });

  it("still honours NEXT_PUBLIC_PLATFORM_CONSOLE_URL on its own", async () => {
    vi.stubEnv("NEXT_PUBLIC_PLATFORM_CONSOLE_URL", "https://old-console.example");
    expect(await billingPage()).toContain('href="https://old-console.example/billing"');
  });

  it("offers no link when no console is configured", async () => {
    expect(await billingPage()).not.toContain("/billing");
  });
});

describe("client components", () => {
  it("shows the church address for the root domain the server passed down", async () => {
    const { ChurchSettingsForm } = await import("@/components/settings/church-settings-form");
    const html = renderToStaticMarkup(
      createElement(ChurchSettingsForm, {
        rootDomain: "passed.example",
        slugLocked: false,
        church: {
          id: "c1",
          name: "Grace",
          slug: "grace",
          timezone: "America/New_York",
          legalName: null,
          accentColor: null,
          logoUrl: null,
          locale: "EN",
        },
        settings: {
          replyToEmail: null,
          displayName: null,
          customerSelfCancelWindowMinutes: 5,
          smsEnabled: false,
        },
      }),
    );
    expect(html).toContain("grace.table.passed.example");
  });
});
