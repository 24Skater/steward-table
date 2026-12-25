import SignInPage from "@/app/auth/sign-in/page";
import { signIn } from "@/lib/auth";
import { hashed } from "@/lib/rate-limit";
import type { ReactElement, ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { type Church, cleanUp, makeChurch, raw } from "./two-churches";

/**
 * The real sign-in form and the real Auth.js, with only the request and the
 * mail service stood in: what matters is the address that lands in the email.
 */
const mocks = vi.hoisted(() => {
  process.env.RESEND_API_KEY = "re_test";
  process.env.GOOGLE_CLIENT_ID = "test-id";
  process.env.GOOGLE_CLIENT_SECRET = "test-secret";
  process.env.AUTH_TRUST_HOST = "true";
  process.env.NEXTAUTH_SECRET = "test-secret";
  return { headers: new Headers() };
});
vi.mock("next/headers", () => ({
  headers: async () => mocks.headers,
  cookies: async () => ({ set: () => {}, get: () => undefined, getAll: () => [] }),
}));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw new Error(`redirect:${to}`);
  },
}));

type Action = (form: FormData) => Promise<void>;

/** The action of the form that asks for a link by email: the page's last. */
function formActions(node: ReactNode): Action[] {
  if (Array.isArray(node)) return node.flatMap(formActions);
  const props = (node as ReactElement<{ action?: Action; children?: ReactNode }>)?.props;
  if (!props) return [];
  return [...(props.action ? [props.action] : []), ...formActions(props.children)];
}

describe.skipIf(!process.env.DATABASE_URL)("the emailed sign-in link", () => {
  const sent: string[] = [];
  const email = `victim-${Date.now()}@example.org`;
  let church: Church;
  let host: string;

  beforeAll(async () => {
    church = await makeChurch();
    host = `${church.slug}-table.example.test`;
    vi.stubGlobal("fetch", async (_url: unknown, init: { body: string }) => {
      sent.push(JSON.parse(init.body).html);
      return new Response("{}");
    });
  });
  afterAll(async () => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await raw.verificationToken.deleteMany({ where: { identifier: email } });
    await cleanUp();
  });
  beforeEach(async () => {
    sent.length = 0;
    // One address throughout, and only so many links an hour.
    await raw.verificationToken.deleteMany({
      where: { identifier: `limit:link:${hashed(email)}` },
    });
    vi.stubEnv("PLATFORM_CHURCH_HOST", "{slug}-table.example.test");
    vi.stubEnv("NEXTAUTH_URL", "");
  });

  /** Posts the form and returns the addresses in whatever mail went out. */
  async function ask(headers: Record<string, string>) {
    // The page is drawn for an honest request; the post is what gets forged.
    mocks.headers = new Headers({ host });
    const page = await SignInPage({ searchParams: Promise.resolve({}) });
    const send = formActions(page).at(-1) as Action;
    const form = new FormData();
    form.set("magic-email", email);
    mocks.headers = new Headers({ host, ...headers });
    await send(form).catch(() => {});
    return sent.flatMap((html) => [...html.matchAll(/href="([^"]+)"/g)].map((m) => m[1] ?? ""));
  }

  it.each([
    ["no forwarded scheme", {}],
    ["https", { "x-forwarded-proto": "https" }],
  ])("links to the church's host with %s", async (_what, headers) => {
    const links = await ask(headers);
    expect(links).toHaveLength(1);
    expect(links[0]).toMatch(new RegExp(`^https://${host}/auth/callback/resend\\?`));
  });

  it("sends one address no more than five an hour, and says why", async () => {
    for (let n = 0; n < 5; n++) await ask({});
    sent.length = 0;
    await expect(signIn("resend", { email, redirectTo: "/orders" })).rejects.toThrow(
      /\/auth\/sign-in\?error=TooManyLinks$/,
    );
    expect(sent).toEqual([]);
  });

  it.each([
    "https://evil.test/auth/signin/resend?x=",
    "https://evil.test/#",
    "https:",
    "javascript",
  ])("sends nothing when the forwarded scheme is %s", async (proto) => {
    expect(await ask({ "x-forwarded-proto": proto })).toEqual([]);
  });

  it.each([
    ["another forwarded host", { "x-forwarded-host": "evil.test" }],
    ["a host that is nobody's", { host: "evil.test" }],
  ])("sends nothing from a path the middleware does not check, with %s", async (_what, headers) => {
    expect(await ask(headers)).toEqual([]);
  });

  describe("self-hosted in production with no address of its own", () => {
    beforeEach(() => {
      vi.stubEnv("PLATFORM_CHURCH_HOST", "");
      vi.stubEnv("AUTH_URL", undefined);
      vi.stubEnv("NODE_ENV", "production");
    });

    it("sends no link, says why, and shows the person a sentence", async () => {
      const log = vi.spyOn(console, "error").mockImplementation(() => {});
      mocks.headers = new Headers({ host: "evil.test" });
      await expect(signIn("resend", { email, redirectTo: "/orders" })).rejects.toThrow(
        "redirect:/auth/sign-in?error=Configuration",
      );
      expect(sent).toEqual([]);
      expect(log).toHaveBeenCalledWith("Set NEXTAUTH_URL: sign-in links are not sent without it.");
      log.mockRestore();

      const page = await SignInPage({
        searchParams: Promise.resolve({ error: "Configuration" }),
      });
      expect(renderToStaticMarkup(page)).toContain("Sign-in by email is not set up");
    });

    it("counts an empty AUTH_URL as no address, as Auth.js does", async () => {
      vi.spyOn(console, "error").mockImplementationOnce(() => {});
      vi.stubEnv("AUTH_URL", "");
      vi.stubEnv("NEXTAUTH_URL", "http://church.test");
      expect(await ask({ "x-forwarded-host": "evil.test" })).toEqual([]);
    });

    it("leaves the other ways of signing in alone", async () => {
      mocks.headers = new Headers({ host: "church.test" });
      await expect(signIn("google", { redirectTo: "/orders" })).rejects.toThrow(
        /redirect:(?!\/auth\/sign-in\?error)/,
      );
    });

    it.each(["NEXTAUTH_URL", "AUTH_URL"])("sends the link once %s is set", async (name) => {
      vi.stubEnv(name, "http://church.test/auth");
      const links = await ask({ "x-forwarded-host": "evil.test" });
      expect(links[0]).toMatch(/^http:\/\/church\.test\/auth\/callback\/resend\?/);
    });
  });

  it("links to NEXTAUTH_URL whatever the request says, when self-hosted", async () => {
    vi.stubEnv("PLATFORM_CHURCH_HOST", "");
    vi.stubEnv("NEXTAUTH_URL", "http://church.test");
    const links = await ask({
      "x-forwarded-proto": "https://evil.test/#",
      "x-forwarded-host": "evil.test",
    });
    expect(links).toHaveLength(1);
    expect(links[0]).toMatch(/^http:\/\/church\.test\/auth\/callback\/resend\?/);
  });
});
