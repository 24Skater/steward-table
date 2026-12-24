import { storefrontUrl } from "@/lib/platform-domain";
import { addressFor, churchHost, onOwnHost, slugFromHost } from "@/lib/platform/church-host";
import { afterEach, describe, expect, it, vi } from "vitest";

const on = (template = "{slug}-table.example.test") => vi.stubEnv("PLATFORM_CHURCH_HOST", template);
const from = (host: string, forwarded?: string) =>
  new Headers(forwarded ? { host, "x-forwarded-host": forwarded } : { host });

afterEach(() => vi.unstubAllEnvs());

describe("without PLATFORM_CHURCH_HOST", () => {
  it("changes nothing", () => {
    vi.stubEnv("PLATFORM_CHURCH_HOST", "");
    expect(churchHost("grace")).toBeNull();
    expect(addressFor("grace", "https://church.example.org")).toBe("https://church.example.org");
    expect(addressFor("grace", "")).toBe("");
    expect(onOwnHost(from("anything.test"), "grace")).toBe(true);
    expect(storefrontUrl("grace", "example.org")).toBe("https://grace.table.example.org");
    expect(storefrontUrl("grace", "localhost:3000")).toBe("http://localhost:3000/grace");
  });
});

describe("with a host for each church", () => {
  it("builds every address from the church's address, not from the request", () => {
    on();
    expect(addressFor("grace", "https://ignored.test")).toBe("https://grace-table.example.test");
    expect(storefrontUrl("grace")).toBe("https://grace-table.example.test/grace");
  });

  it("reads the church from its own host, whatever the case", () => {
    on();
    expect(slugFromHost(from("Grace-Table.Example.test"))).toBe("grace");
    expect(slugFromHost(from("first-b-table.example.test"))).toBe("first-b");
    expect(slugFromHost(from("grace-table.example.test", "grace-table.example.test"))).toBe(
      "grace",
    );
  });

  it.each([
    "evil.test",
    "table.example.test",
    "-table.example.test",
    "grace-table.example.test.evil.test",
    "a.grace-table.example.test",
    "grace-table.example.test:8443",
  ])("reads no church from %s", (host) => {
    on();
    expect(slugFromHost(from(host))).toBeNull();
  });

  it("refuses a forwarded host that says otherwise, since sign-in links follow it", () => {
    on();
    expect(slugFromHost(from("grace-table.example.test", "evil.test"))).toBeNull();
    expect(slugFromHost(from("grace-table.example.test", "hope-table.example.test"))).toBeNull();
  });

  it("serves only the church whose host it is", () => {
    on();
    expect(onOwnHost(from("grace-table.example.test"), "grace")).toBe(true);
    expect(onOwnHost(from("grace-table.example.test"), "hope")).toBe(false);
  });

  it("refuses every host when the setting has no {slug}", () => {
    on("table.example.test");
    expect(slugFromHost(from("table.example.test"))).toBeNull();
  });
});
