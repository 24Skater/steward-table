import { POST as provisionRoute } from "@/app/api/internal/provision/route";
import { GET as authGet } from "@/app/auth/[...nextauth]/route";
import OnboardingPage from "@/app/onboarding/page";
import { auth, signIn } from "@/lib/auth";
import bcrypt from "bcryptjs";
import { UnsecuredJWT } from "jose";
import { NextRequest } from "next/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanUp, makeChurch, raw } from "./two-churches";

/**
 * The real provisioning route and the real Auth.js, with only the request and
 * the mail service stood in.
 */
const mocks = vi.hoisted(() => {
  process.env.RESEND_API_KEY = "re_test";
  process.env.AUTH_TRUST_HOST = "true";
  process.env.NEXTAUTH_SECRET = "test-secret";
  process.env.PLATFORM_SERVICE_TOKEN = "stw_svc_table_integration";
  return { headers: new Headers(), jar: new Map<string, string>() };
});
vi.mock("next/headers", () => ({
  headers: async () => mocks.headers,
  cookies: async () => ({
    set: (name: string, value: string) => mocks.jar.set(name, value),
    get: () => undefined,
    getAll: () => [],
  }),
}));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw new Error(`redirect:${to}`);
  },
}));

const TEMPLATE = "{slug}-table.example.test";
const hostOf = (slug: string) => TEMPLATE.replace("{slug}", slug);
const PASSWORD = "squatter-password";

describe.skipIf(!process.env.DATABASE_URL)("the owner of a provisioned church", () => {
  const tag = `o${Date.now()}`;
  const churchIds: string[] = [];
  const addresses: string[] = [];
  const sent: string[] = [];
  let count = 0;

  beforeAll(() => {
    vi.stubGlobal("fetch", async (_url: unknown, init: { body: string }) => {
      sent.push(JSON.parse(init.body).html);
      return new Response("{}");
    });
  });
  beforeEach(() => {
    vi.stubEnv("PLATFORM_CHURCH_HOST", TEMPLATE);
    vi.stubEnv("NEXTAUTH_URL", "");
    mocks.headers = new Headers();
    mocks.jar.clear();
    sent.length = 0;
  });
  afterAll(async () => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await raw.church.deleteMany({ where: { id: { in: churchIds } } });
    await cleanUp();
    await raw.user.deleteMany({
      where: { OR: [{ email: { in: addresses } }, { name: { startsWith: tag } }] },
    });
  });

  function newOrg() {
    const orgId = crypto.randomUUID();
    churchIds.push(orgId);
    return { orgId, slug: `${tag}-${churchIds.length}`, organizationName: "Test Church" };
  }
  type Org = ReturnType<typeof newOrg>;

  function address() {
    const email = `${tag}-${++count}@example.org`;
    addresses.push(email);
    return email;
  }

  async function provision(org: Org, ownerEmail?: string) {
    const res = await provisionRoute(
      new NextRequest("http://table:3000/api/internal/provision", {
        method: "POST",
        headers: { authorization: `Bearer ${process.env.PLATFORM_SERVICE_TOKEN}` },
        body: JSON.stringify({ ...org, ownerEmail }),
      }),
    );
    return { status: res.status, body: await res.json() };
  }

  const members = (org: Org) =>
    raw.membership.findMany({
      where: { churchId: org.orgId },
      select: { roles: true, status: true, user: { select: { id: true, email: true } } },
    });

  /** A request from this browser to the church's own address. */
  const at = (org: Org, cookie = "") => {
    mocks.headers = new Headers({ host: hostOf(org.slug), cookie });
  };

  const cookieOf = (pairs: [string, string][]) => pairs.map((p) => p.join("=")).join("; ");

  /** Asks for a link at the church's address and follows it; returns the session cookie. */
  async function signInByLink(org: Org, email: string) {
    at(org);
    sent.length = 0;
    await signIn("resend", { email, redirectTo: "/orders" }).catch(() => {});
    const link = /href="([^"]+)"/.exec(sent[0] ?? "")?.[1]?.replaceAll("&amp;", "&");
    expect(link).toContain(`https://${hostOf(org.slug)}/auth/callback/resend`);
    const res = await authGet(new NextRequest(link as string, { headers: mocks.headers }));
    return res.headers
      .getSetCookie()
      .map((c) => c.split(";")[0])
      .join("; ");
  }

  async function signInByPassword(org: Org, email: string) {
    at(org);
    mocks.jar.clear();
    await signIn("credentials", { email, password: PASSWORD, redirect: false });
    return cookieOf([...mocks.jar]);
  }

  /** The churches and roles this browser holds at the church's address. */
  async function holds(org: Org, cookie: string) {
    at(org, cookie);
    const session = await auth();
    return (session?.user.memberships ?? []).map((m) => [m.churchId, m.roles.join()]);
  }

  const account = (email: string, verified: boolean, provider = "google") => ({
    create: {
      type: "oidc",
      provider,
      providerAccountId: `${provider}-${email}`,
      id_token: new UnsecuredJWT({ email, email_verified: verified }).encode(),
    },
  });

  async function existing(email: string, data: object) {
    return raw.user.create({ data: { email, name: `${tag}-existing`, ...data } });
  }

  it("lets the owner into a second church by its own address, not into onboarding", async () => {
    const [first, second] = [newOrg(), newOrg()];
    const [other, owner] = [address(), address()];
    await provision(first, other);
    expect((await provision(second, owner)).status).toBe(201);

    const cookie = await signInByLink(second, owner);

    expect(await holds(second, cookie)).toEqual([[second.orgId, "OWNER"]]);
    expect(await holds(first, cookie)).toEqual([]);
    at(second, cookie);
    await expect(OnboardingPage()).rejects.toThrow(/^redirect:\/$/);
    expect(await members(first)).toMatchObject([{ user: { email: other } }]);
  });

  it("makes an account with no way in but the mailbox", async () => {
    const org = newOrg();
    const email = address();
    await provision(org, email.toUpperCase());

    const user = await raw.user.findUniqueOrThrow({
      where: { email },
      include: { accounts: true },
    });
    expect(user).toMatchObject({ passwordHash: null, emailVerified: null, accounts: [] });
    await expect(signInByPassword(org, email)).rejects.toThrow();
  });

  it.each([
    ["proved it by an emailed link", { emailVerified: new Date() }],
    ["proved it with a provider", "verified"],
    ["has no way in but the mailbox", {}],
  ])("gives the church to the account that %s", async (_what, data) => {
    const org = newOrg();
    const email = address();
    const extra = data === "verified" ? { accounts: account(email, true, "auth0") } : data;
    const user = await existing(email, extra as object);

    await provision(org, email);

    expect(await members(org)).toMatchObject([{ user: { id: user.id }, roles: ["OWNER"] }]);
  });

  it("keeps an earlier password and open session out of the new church", async () => {
    const elsewhere = await makeChurch();
    const email = address();
    const passwordHash = await bcrypt.hash(PASSWORD, 4);
    const squatter = await existing(email, {
      passwordHash,
      memberships: { create: { churchId: elsewhere.churchId, roles: ["STAFF"] } },
    });
    const org = newOrg();
    const before = await signInByPassword(org, email);
    at(org, before);
    expect((await auth())?.user.id).toBe(squatter.id);

    await provision(org, email);

    expect(await holds(org, before)).toEqual([]);
    await expect(signInByPassword(org, email)).rejects.toThrow();
    expect(await holds(org, await signInByLink(org, email))).toEqual([[org.orgId, "OWNER"]]);
    expect(await raw.membership.count({ where: { userId: squatter.id } })).toBe(1);
  });

  it.each([
    ["a provider that had not verified it", (e: string) => ({ accounts: account(e, false) })],
    [
      "such a provider, before the owner used an emailed link",
      (e: string) => ({ emailVerified: new Date(), accounts: account(e, false) }),
    ],
    [
      "a password and somebody else's verified sign-in",
      (e: string) => ({ passwordHash: "x", accounts: account(`not-${e}`, true) }),
    ],
    ["a removed account", () => ({ deletedAt: new Date(), emailVerified: new Date() })],
  ])("gives nothing to an account held through %s", async (_what, data) => {
    const org = newOrg();
    const email = address();
    const squatter = await existing(email, data(email));

    expect((await provision(org, email)).status).toBe(201);

    const [owner] = await members(org);
    expect(owner).toMatchObject({ roles: ["OWNER"], user: { email } });
    expect(owner?.user.id).not.toBe(squatter.id);
  });

  it("repairs a church that has no owner when the console calls again", async () => {
    const org = newOrg();
    const email = address();
    await provision(org);
    expect(await members(org)).toEqual([]);

    expect((await provision(org, email)).status).toBe(200);

    expect(await members(org)).toMatchObject([{ roles: ["OWNER"], user: { email } }]);
  });

  it("adds no second owner and brings back nobody who was removed", async () => {
    const org = newOrg();
    const [first, second] = [address(), address()];
    await provision(org, first);
    await provision(org, second);
    expect(await members(org)).toMatchObject([{ user: { email: first } }]);

    const gone = await existing(second, {
      memberships: { create: { churchId: org.orgId, roles: ["OWNER"], status: "REMOVED" } },
    });
    await provision(org, second);

    const row = await raw.membership.findUnique({
      where: { userId_churchId: { userId: gone.id, churchId: org.orgId } },
    });
    expect(row?.status).toBe("REMOVED");
  });

  it.each([
    ["a new church", false],
    ["a church with no owner", true],
  ])("survives two calls at once for %s", async (_what, made) => {
    const org = newOrg();
    if (made) await provision(org);
    const emails = [address(), address()];

    const answers = await Promise.all(emails.map((email) => provision(org, email)));

    expect(answers.map((a) => a.body.state)).toEqual(["ready", "ready"]);
    expect(await members(org)).toHaveLength(1);
  });

  it("leaves neither church nor owner when the owner cannot be saved", async () => {
    const org = newOrg();
    const email = address();
    await raw.$executeRawUnsafe(
      `CREATE FUNCTION t238_refuse() RETURNS trigger AS $$ BEGIN
         IF NEW."churchId" = '${org.orgId}' THEN RAISE EXCEPTION 'refused'; END IF;
         RETURN NEW;
       END $$ LANGUAGE plpgsql`,
    );
    await raw.$executeRawUnsafe(
      "CREATE TRIGGER t238_refuse BEFORE INSERT ON memberships FOR EACH ROW EXECUTE FUNCTION t238_refuse()",
    );
    try {
      await expect(provision(org, email)).rejects.toThrow();
    } finally {
      await raw.$executeRawUnsafe("DROP FUNCTION t238_refuse() CASCADE");
    }

    expect(await raw.church.findUnique({ where: { id: org.orgId } })).toBeNull();
    expect(await raw.user.findUnique({ where: { email } })).toBeNull();
  });

  it("answers alike and logs no address, whether or not it had an account", async () => {
    const logs = (["log", "info", "warn", "error"] as const).map((level) =>
      vi.spyOn(console, level),
    );
    const [known, squatted, unknown] = [address(), address(), address()];
    await existing(known, { emailVerified: new Date() });
    await existing(squatted, { passwordHash: "x" });

    const answers = [];
    for (const email of [known, squatted, unknown]) {
      const org = newOrg();
      const { status, body } = await provision(org, email);
      answers.push([status, { ...body, churchId: body.churchId === org.orgId }]);
    }

    expect(new Set(answers.map((a) => JSON.stringify(a))).size).toBe(1);
    const written = JSON.stringify(logs.flatMap((spy) => spy.mock.calls));
    for (const email of [known, squatted, unknown]) expect(written).not.toContain(email);
    for (const spy of logs) spy.mockRestore();
  });
});
