import { ChurchSettingsForm } from "@/components/settings/church-settings-form";
import { register } from "@/instrumentation";
import { configProblems } from "@/lib/platform/church-host";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

describe("settings that would break church hosts", () => {
  beforeEach(() => {
    vi.stubEnv("PLATFORM_CHURCH_HOST", "{slug}-table.example.test");
    vi.stubEnv("PLATFORM_ROOT_DOMAIN", "example.test");
    vi.stubEnv("NEXT_PUBLIC_PLATFORM_ROOT_DOMAIN", "");
    vi.stubEnv("NEXTAUTH_URL", "");
    vi.stubEnv("AUTH_URL", "");
  });
  afterEach(() => vi.unstubAllEnvs());

  it.each([
    ["NEXTAUTH_URL", "https://table.example.test", /Unset NEXTAUTH_URL/],
    ["AUTH_URL", "https://table.example.test", /Unset AUTH_URL/],
    ["PLATFORM_CHURCH_HOST", "table.example.test", /\{slug\}/],
    ["PLATFORM_CHURCH_HOST", "https://{slug}-table.example.test", /no "\/"/],
    ["PLATFORM_CHURCH_HOST", "{slug}-table.example.test/", /no "\/"/],
    ["PLATFORM_ROOT_DOMAIN", "", /PLATFORM_ROOT_DOMAIN/],
  ])("reports %s=%s", (name, value, message) => {
    vi.stubEnv(name, value);
    expect(configProblems()).toEqual([expect.stringMatching(message)]);
  });

  it("finds nothing wrong with a right setting, or with none", () => {
    expect(configProblems()).toEqual([]);
    vi.stubEnv("PLATFORM_CHURCH_HOST", "");
    vi.stubEnv("NEXTAUTH_URL", "http://church.test");
    expect(configProblems()).toEqual([]);
  });

  it("says so when the server starts", () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubEnv("NEXTAUTH_URL", "https://table.example.test");
    register();
    expect(log).toHaveBeenCalledWith(expect.stringContaining("Unset NEXTAUTH_URL"));
    log.mockRestore();
  });

  const form = (ownHost: string | null, slugLocked: boolean) =>
    renderToStaticMarkup(
      createElement(ChurchSettingsForm, {
        rootDomain: "example.test",
        ownHost,
        slugLocked,
        church: {
          id: "c",
          name: "Grace",
          slug: "grace",
          timezone: "America/Chicago",
          legalName: null,
          accentColor: null,
          logoUrl: null,
          locale: "EN",
        },
        settings: {
          replyToEmail: null,
          displayName: null,
          customerSelfCancelWindowMinutes: 15,
          smsEnabled: false,
        },
      }),
    );

  it("warns what a new address breaks, only where it can be changed and names a host", () => {
    const warning = "Changing it breaks your Stripe webhook";
    expect(form("grace-table.example.test", false)).toContain(warning);
    expect(form("grace-table.example.test", true)).not.toContain(warning);
    expect(form(null, false)).not.toContain(warning);
  });
});
