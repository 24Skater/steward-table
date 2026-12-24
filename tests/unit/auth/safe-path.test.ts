import SignInPage from "@/app/auth/sign-in/page";
import { authConfig } from "@/lib/auth/config";
import { safePath } from "@/lib/auth/safe-path";
import { describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ redirect: vi.fn() }));
vi.mock("@/lib/auth", () => ({ auth: async () => ({ user: { id: "u" } }) }));
vi.mock("next/navigation", () => ({ redirect: mocks.redirect }));

const ELSEWHERE = [
  "https://evil.test",
  "https://evil.test/orders",
  "javascript:alert(1)",
  "evil.test",
  "//evil.test",
  "///evil.test",
  "/\\evil.test",
  "\\\\evil.test",
  "/%2f%2fevil.test",
  "/%2Fevil.test",
  "/%5cevil.test",
  "%2F%2Fevil.test",
  "/\t/evil.test",
  "/\n/evil.test",
  "/%09/evil.test",
  "/%0d%0aLocation:evil",
  "/..//evil.test",
  "/%2e%2e//evil.test",
  "/%",
  "",
];
const HERE = ["/", "/orders", "/orders?status=READY&q=a%20b#top", "/grace/order/1"];

describe("where somebody may be sent after signing in", () => {
  it.each(ELSEWHERE)("refuses %j", (value) => {
    expect(safePath(value, "/orders")).toBe("/orders");
  });

  it.each(HERE)("keeps %j", (value) => {
    expect(safePath(value, "/x")).toBe(value);
  });

  it("refuses a value given twice", () => {
    expect(safePath(["/a", "/b"], "/orders")).toBe("/orders");
  });

  const base = "https://grace-table.example.test";
  const redirected = (url: string) => authConfig.callbacks?.redirect?.({ url, baseUrl: base });

  it("lets Auth.js redirect only within the same origin", async () => {
    for (const url of [`${base}.evil.test/x`, `${base}@evil.test`, "//evil.test", "http://["]) {
      expect(await redirected(url)).toBe(base);
    }
    expect(await redirected("/orders")).toBe(`${base}/orders`);
    expect(await redirected(`${base}/orders?a=1`)).toBe(`${base}/orders?a=1`);
  });

  it.each([
    ["https://evil.test", "/orders"],
    ["//evil.test", "/orders"],
    ["/reports", "/reports"],
  ])("sends somebody already signed in from %s to %s", async (callbackUrl, to) => {
    mocks.redirect.mockClear();
    await SignInPage({ searchParams: Promise.resolve({ callbackUrl }) });
    expect(mocks.redirect).toHaveBeenNthCalledWith(1, to);
  });
});
