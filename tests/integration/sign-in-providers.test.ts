import { NextRequest } from "next/server";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

/**
 * Which ways in are offered, through the real page, the real route handlers and
 * the real Auth.js. The environment is read when the modules load, so each case
 * loads them again. The providers' own servers are stood in.
 */
const mocks = vi.hoisted(() => ({ headers: new Headers(), asked: [] as string[] }));
vi.mock("next/headers", () => ({
  headers: async () => mocks.headers,
  cookies: async () => ({ set: () => {}, get: () => undefined, getAll: () => [] }),
}));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw new Error(`redirect:${to}`);
  },
}));

const CHURCH = "grace-table.example.test";
const GOOGLE = { GOOGLE_CLIENT_ID: "gid", GOOGLE_CLIENT_SECRET: "gsecret" };
const NOT_OFFERED = [
  ["there are no credentials", {}],
  ["there is only an id", { GOOGLE_CLIENT_ID: "gid" }],
  ["there is only a secret", { GOOGLE_CLIENT_SECRET: "gsecret" }],
  ["each church has a host", { ...GOOGLE, PLATFORM_CHURCH_HOST: "{slug}-table.example.test" }],
] as const;

async function load(env: Record<string, string | undefined>) {
  vi.resetModules();
  const settings = {
    AUTH_TRUST_HOST: "true",
    NEXTAUTH_SECRET: "test-secret",
    NEXTAUTH_URL: env.PLATFORM_CHURCH_HOST ? "" : "http://church.test",
    PLATFORM_CHURCH_HOST: "",
    // Unset, not empty: only then does Auth.js read its own names for them.
    GOOGLE_CLIENT_ID: undefined,
    GOOGLE_CLIENT_SECRET: undefined,
    AUTH_GOOGLE_ID: undefined,
    AUTH_GOOGLE_SECRET: undefined,
    AUTH0_ISSUER: "",
    ...env,
  };
  for (const [name, value] of Object.entries(settings)) vi.stubEnv(name, value);
  const host = env.PLATFORM_CHURCH_HOST ? CHURCH : "church.test";
  const origin = `${env.PLATFORM_CHURCH_HOST ? "https" : "http"}://${host}`;
  mocks.headers = new Headers({ host });
  mocks.asked = [];
  const route = await import("@/app/auth/[...nextauth]/route");
  const { signIn } = await import("@/lib/auth");
  const Page = (await import("@/app/auth/sign-in/page")).default;
  const html = renderToStaticMarkup(await Page({ searchParams: Promise.resolve({}) }));
  const request = (path: string, init?: ConstructorParameters<typeof NextRequest>[1]) =>
    new NextRequest(`${origin}${path}`, {
      ...init,
      headers: { host, ...(init?.headers as Record<string, string>) },
    });
  /** Posts to the provider's own address, with a good CSRF token. */
  const post = async (path: string) => {
    const csrf = await route.GET(request("/auth/csrf"));
    const { csrfToken } = await csrf.json();
    const cookie = csrf.headers.getSetCookie().map((c) => c.split(";")[0]);
    return route.POST(
      request(path, {
        method: "POST",
        headers: {
          cookie: cookie.join("; "),
          "content-type": "application/x-www-form-urlencoded",
        },
        body: new URLSearchParams({ csrfToken }).toString(),
      }),
    );
  };
  return { html, signIn, post, get: (path: string) => route.GET(request(path)) };
}

describe("the ways in that are offered", () => {
  beforeAll(() => {
    vi.stubGlobal("fetch", async (input: string | URL | Request) => {
      const url = new URL(input instanceof Request ? input.url : input);
      mocks.asked.push(url.hostname);
      return Response.json({
        issuer: url.origin,
        authorization_endpoint: `${url.origin}/authorize`,
        token_endpoint: `${url.origin}/token`,
        jwks_uri: `${url.origin}/jwks`,
      });
    });
  });
  afterAll(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it.each([
    ["GOOGLE_CLIENT_ID", GOOGLE],
    ["AUTH_GOOGLE_ID, Auth.js's own name", { AUTH_GOOGLE_ID: "gid", AUTH_GOOGLE_SECRET: "s" }],
  ])("offers Google on a self-hosted install with %s", async (_name, env) => {
    const { html, post } = await load(env);

    expect(html).toContain("Continue with Google");
    expect(html).toContain("continue with Google.");
    const to = new URL((await post("/auth/signin/google")).headers.get("location") ?? "");
    expect(to.origin).toBe("https://accounts.google.com");
    expect(to.searchParams.get("client_id")).toBe("gid");
    expect(to.searchParams.get("redirect_uri")).toBe("http://church.test/auth/callback/google");
  });

  it.each(NOT_OFFERED)("does not offer Google when %s", async (_why, env) => {
    const { html, get, post } = await load(env);

    expect(html).not.toContain("Google");
    expect(html).toContain("Send link");
    const answers = [
      await get("/auth/signin/google"),
      await post("/auth/signin/google"),
      await get("/auth/callback/google?code=c&state=s"),
    ];
    for (const res of answers) {
      expect(res.status).toBe(302);
      expect(res.headers.get("location")).toMatch(/\/auth\/(error|sign-in|signin)\b/);
    }
    expect(mocks.asked).toEqual([]);
  });

  it("asks Steward ID for state, nonce and PKCE", async () => {
    const { signIn } = await load({
      AUTH0_ISSUER: "https://id.example.test",
      AUTH0_CLIENT_ID: "cid",
      AUTH0_CLIENT_SECRET: "secret",
    });

    const sent = await signIn("auth0", { redirectTo: "/orders" }).catch((e: Error) => e.message);
    const asked = new URL(String(sent).replace("redirect:", "")).searchParams;
    for (const check of ["state", "nonce", "code_challenge"]) {
      expect(asked.get(check), check).toBeTruthy();
    }
  });
});
