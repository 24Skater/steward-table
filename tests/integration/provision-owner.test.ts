import { readFileSync } from "node:fs";
import { POST as provisionRoute } from "@/app/api/internal/provision/route";
import { GET as authGet } from "@/app/auth/[...nextauth]/route";
import SignInPage from "@/app/auth/sign-in/page";
import OnboardingPage from "@/app/onboarding/page";
import { auth, signIn } from "@/lib/auth";
import bcrypt from "bcryptjs";
import { SignJWT, UnsecuredJWT, generateKeyPair } from "jose";
import { NextRequest } from "next/server";
import { renderToStaticMarkup } from "react-dom/server";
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
  process.env.AUTH0_ISSUER = "https://id.example.test";
  process.env.AUTH0_CLIENT_ID = "table";
  process.env.AUTH0_CLIENT_SECRET = "secret";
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
const ISSUER = "https://id.example.test";

/** Steward ID as Auth.js calls it: discovery, then a token for this verified address. */
async function identityProvider(url: string, email: string, nonce: string) {
  if (url.endsWith("/.well-known/openid-configuration")) {
    return Response.json({
      issuer: ISSUER,
      authorization_endpoint: `${ISSUER}/authorize`,
      token_endpoint: `${ISSUER}/token`,
      userinfo_endpoint: `${ISSUER}/userinfo`,
      jwks_uri: `${ISSUER}/jwks`,
    });
  }
  const { privateKey } = await generateKeyPair("RS256");
  const idToken = await new SignJWT({ email, email_verified: true, nonce })
    .setProtectedHeader({ alg: "RS256" })
    .setIssuer(ISSUER)
    .setAudience("table")
    .setSubject(`auth0-${email}`)
    .setIssuedAt()
    .setExpirationTime("5m")
    .sign(privateKey);
  return Response.json({ access_token: "access", token_type: "bearer", id_token: idToken });
}

describe.skipIf(!process.env.DATABASE_URL)("the owner of a provisioned church", () => {
  const tag = `o${Date.now()}`;
  const churchIds: string[] = [];
  const addresses: string[] = [];
  const sent: string[] = [];
  let count = 0;
  let ssoAddress = "";
  let ssoNonce = "";

  beforeAll(() => {
    vi.stubGlobal("fetch", async (url: unknown, init: { body: string }) => {
      if (String(url).startsWith(ISSUER))
        return identityProvider(String(url), ssoAddress, ssoNonce);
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
  const at = (org: Pick<Org, "slug">, cookie = "") => {
    mocks.headers = new Headers({ host: hostOf(org.slug), cookie });
  };

  const cookieOf = (pairs: [string, string][]) => pairs.map((p) => p.join("=")).join("; ");

  const cookiesOf = (res: Response) =>
    res.headers
      .getSetCookie()
      .map((c) => c.split(";")[0])
      .join("; ");

  async function signInBySso(org: Pick<Org, "slug">, email: string) {
    ssoAddress = email;
    at(org);
    mocks.jar.clear();
    const sent = new URL(await signIn("auth0", { redirect: false }));
    ssoNonce = sent.searchParams.get("nonce") ?? "";
    const headers = new Headers({ host: hostOf(org.slug), cookie: cookieOf([...mocks.jar]) });
    const state = sent.searchParams.get("state");
    const back = `https://${hostOf(org.slug)}/auth/callback/auth0?code=c&state=${state}`;
    return cookiesOf(await authGet(new NextRequest(back, { headers })));
  }

  /** Asks for a link at the church's address and follows it; returns the session cookie. */
  async function signInByLink(org: Pick<Org, "slug">, email: string) {
    at(org);
    sent.length = 0;
    await signIn("resend", { email, redirectTo: "/orders" }).catch(() => {});
    const link = /href="([^"]+)"/.exec(sent[0] ?? "")?.[1]?.replaceAll("&amp;", "&");
    expect(link).toContain(`https://${hostOf(org.slug)}/auth/callback/resend`);
    const res = await authGet(new NextRequest(link as string, { headers: mocks.headers }));
    return cookiesOf(res);
  }

  async function signInByPassword(org: Pick<Org, "slug">, email: string) {
    at(org);
    mocks.jar.clear();
    await signIn("credentials", { email, password: PASSWORD, redirect: false });
    return cookieOf([...mocks.jar]);
  }

  /** The churches and roles this browser holds at the church's address. */
  async function holds(org: Pick<Org, "slug">, cookie: string) {
    at(org, cookie);
    const session = await auth();
    return (session?.user.memberships ?? []).map((m) => [m.churchId, m.roles.join()]);
  }

  const stored = (email: string, id_token: string | null, provider = "google") => ({
    create: { type: "oidc", provider, providerAccountId: `${provider}-${email}`, id_token },
  });

  const account = (email: string, verified: boolean, provider = "google") =>
    stored(email, new UnsecuredJWT({ email, email_verified: verified }).encode(), provider);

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

  /** Somebody who set a password for the address and, unless told otherwise, is in no church. */
  async function withPassword(email: string, data: object = {}) {
    const passwordHash = await bcrypt.hash(PASSWORD, 4);
    return existing(email, { passwordHash, ...data });
  }

  const emailOf = async (userId: string) =>
    (await raw.user.findUniqueOrThrow({ where: { id: userId } })).email;

  it("keeps an earlier password and open session out of the new church", async () => {
    const email = address();
    const squatter = await withPassword(email, { emailVerified: new Date() });
    const org = newOrg();
    const before = await signInByPassword(org, email);
    at(org, before);
    expect((await auth())?.user.id).toBe(squatter.id);

    await provision(org, email);

    expect(await holds(org, before)).toEqual([]);
    await expect(signInByPassword(org, email)).rejects.toThrow();
    expect(await holds(org, await signInByLink(org, email))).toEqual([[org.orgId, "OWNER"]]);
  });

  const conflict = {
    status: 409,
    body: {
      state: "failed",
      error: "owner_account_conflict",
      detail: expect.stringContaining("docs/MULTI-TENANCY.md"),
    },
  };

  it.each([
    ["a new church", "ACTIVE", false],
    ["a church with no owner", "ACTIVE", true],
    ["a new church", "SUSPENDED", false],
  ])("changes nothing for %s when the account is %s elsewhere", async (_what, status, made) => {
    const elsewhere = await makeChurch();
    const email = address();
    const holder = await withPassword(email, {
      memberships: {
        create: { churchId: elsewhere.churchId, roles: ["STAFF"], status: status as "ACTIVE" },
      },
    });
    const org = newOrg();
    if (made) {
      await raw.church.create({ data: { id: org.orgId, slug: org.slug, name: "Older" } });
    }
    const log = vi.spyOn(console, "warn").mockImplementation(() => {});

    const answer = await provision(org, email);

    expect(answer).toMatchObject(conflict);
    expect(JSON.stringify(answer)).not.toContain(email);
    expect(log.mock.calls).toEqual([[expect.stringContaining(holder.id)]]);
    expect(JSON.stringify(log.mock.calls)).not.toContain(email);
    log.mockRestore();
    expect(await raw.church.count({ where: { id: org.orgId } })).toBe(made ? 1 : 0);
    expect(await raw.kitchen.count({ where: { churchId: org.orgId } })).toBe(0);
    expect(await members(org)).toEqual([]);
    expect(await emailOf(holder.id)).toBe(email);
    expect(await signInByPassword(elsewhere, email)).toContain("session-token");
  });

  it.each([
    ["a removed membership", { status: "REMOVED" }, {}],
    ["only a deleted church", {}, { deletedAt: new Date() }],
  ])("takes the address from an account with %s", async (_what, membership, churchData) => {
    const elsewhere = await makeChurch();
    await raw.church.update({ where: { id: elsewhere.churchId }, data: churchData });
    const email = address();
    const holder = await withPassword(email, {
      memberships: {
        create: { churchId: elsewhere.churchId, roles: ["STAFF"], ...(membership as object) },
      },
    });

    expect((await provision(newOrg(), email)).status).toBe(201);

    expect(await emailOf(holder.id)).toBeNull();
  });

  it("frees Steward ID for the new account when the old one gives up the address", async () => {
    const org = newOrg();
    const email = address();
    const old = await withPassword(email, { accounts: stored(email, null, "auth0") });

    await provision(org, email);

    expect(await raw.account.count({ where: { userId: old.id } })).toBe(0);
    expect(await holds(org, await signInBySso(org, email))).toEqual([[org.orgId, "OWNER"]]);
  });

  /** The SQL under owner_account_conflict, as written: one list of statements per block. */
  function documentedSteps() {
    const doc = readFileSync("docs/MULTI-TENANCY.md", "utf8").replaceAll("\r\n", "\n");
    return [...doc.matchAll(/```sql\n([\s\S]*?)```/g)].map((block) =>
      (block[1] ?? "")
        .split(";")
        .map((line) => line.trim())
        .filter((line) => line && line !== "BEGIN" && line !== "COMMIT"),
    );
  }

  async function run(statements: string[] | undefined, userId: string, email: string) {
    expect(statements?.length).toBeGreaterThan(0);
    await raw.$transaction(
      (statements ?? []).map((sql) =>
        raw.$executeRawUnsafe(
          sql.replaceAll("<user id>", userId).replaceAll("<owner address, lower case>", email),
        ),
      ),
    );
  }

  it.each([
    ["a new church", false],
    ["a church where the old account is staff", true],
  ])("moves the churches as documented, for %s", async (_what, made) => {
    const elsewhere = await makeChurch();
    const email = address();
    const holder = await withPassword(email, {
      accounts: stored(email, null, "auth0"),
      memberships: { create: { churchId: elsewhere.churchId, roles: ["ADMIN"] } },
    });
    const org = newOrg();
    if (made) {
      await raw.church.create({ data: { id: org.orgId, slug: org.slug, name: "Older" } });
      await raw.membership.create({
        data: { userId: holder.id, churchId: org.orgId, roles: ["STAFF"] },
      });
    }
    const there = { slug: elsewhere.slug };
    const before = await signInByPassword(there, email);
    expect(await holds(there, before)).toHaveLength(1);
    expect((await provision(org, email)).status).toBe(409);

    const [release, move] = documentedSteps();
    await run(release, holder.id, email);
    expect((await provision(org, email)).status).toBe(made ? 200 : 201);
    await run(move, holder.id, email);

    expect(await holds(org, before)).toEqual([]);
    expect(await holds(there, before)).toEqual([]);
    for (const signInAs of [signInByLink, signInBySso]) {
      expect(await holds(org, await signInAs(org, email))).toEqual([[org.orgId, "OWNER"]]);
      expect(await holds(there, await signInAs(there, email))).toEqual([
        [elsewhere.churchId, "ADMIN"],
      ]);
    }
  });

  const two = (first: ReturnType<typeof account>, second: ReturnType<typeof account>) => ({
    create: [first.create, second.create],
  });

  it.each([
    ["a provider that had not verified it", (e: string) => ({ accounts: account(e, false) })],
    [
      "such a provider, before the owner used an emailed link",
      (e: string) => ({ emailVerified: new Date(), accounts: account(e, false) }),
    ],
    ["a sign-in for another address", (e: string) => ({ accounts: account(`not-${e}`, true) })],
    [
      "one vouching provider and one that does not",
      (e: string) => ({ accounts: two(account(e, true), account(`not-${e}`, true, "auth0")) }),
    ],
    ["a sign-in with no stored token", (e: string) => ({ accounts: stored(e, null) })],
    ["a sign-in with an empty token", (e: string) => ({ accounts: stored(e, "") })],
    ["a sign-in with an unreadable token", (e: string) => ({ accounts: stored(e, "not.a.token") })],
    ["a password", () => ({ passwordHash: "x" })],
    ["a password and a proven address", () => ({ passwordHash: "x", emailVerified: new Date() })],
    [
      "a password and a vouching provider",
      (e: string) => ({ passwordHash: "x", accounts: account(e, true) }),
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

  it("reads the provider's address whatever its case", async () => {
    const org = newOrg();
    const email = address();
    const user = await existing(email, { accounts: account(email.toUpperCase(), true) });

    await provision(org, email);

    expect((await members(org))[0]?.user.id).toBe(user.id);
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

  const join = async (org: Org, data: object, user: object = {}) => {
    const email = address();
    const row = await existing(email, {
      ...user,
      memberships: { create: { churchId: org.orgId, ...data } },
    });
    return { email, id: row.id };
  };

  it.each([
    ["only staff", { roles: ["STAFF"] }, {}],
    ["a removed owner", { roles: ["OWNER"], status: "REMOVED" }, {}],
    ["a suspended owner", { roles: ["OWNER"], status: "SUSPENDED" }, {}],
    ["a deleted account as owner", { roles: ["OWNER"] }, { deletedAt: new Date() }],
    ["an owner with no address", { roles: ["OWNER"] }, { email: null }],
  ])("adds an owner to a church with %s", async (_what, membership, user) => {
    const org = newOrg();
    await provision(org);
    await join(org, membership, user);
    const email = address();

    await provision(org, email);

    expect(await members(org)).toContainEqual(
      expect.objectContaining({
        status: "ACTIVE",
        roles: ["OWNER"],
        user: expect.objectContaining({ email }),
      }),
    );
  });

  it.each([
    ["removed", { roles: ["OWNER"], status: "REMOVED" }],
    ["suspended", { roles: ["OWNER"], status: "SUSPENDED" }],
    ["demoted", { roles: ["STAFF"] }],
  ])("restores a %s owner when the church has no other", async (_what, membership) => {
    const org = newOrg();
    await provision(org);
    const { email, id } = await join(org, membership);

    await provision(org, email);

    expect(await members(org)).toMatchObject([
      { status: "ACTIVE", roles: ["OWNER"], user: { id } },
    ]);
  });

  it("gives a deleted church no owner", async () => {
    const org = newOrg();
    await provision(org);
    await raw.church.update({ where: { id: org.orgId }, data: { deletedAt: new Date() } });

    expect((await provision(org, address())).status).toBe(409);

    expect(await members(org)).toEqual([]);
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

  it("creates two churches at once for the same new address", async () => {
    const email = address();

    const answers = await Promise.all([newOrg(), newOrg()].map((org) => provision(org, email)));

    expect(answers.map((a) => a.status)).toEqual([201, 201]);
  });

  it.each([
    ["both", true, true, "Use “Continue with Steward ID” or the emailed link below."],
    ["only email", false, true, "Use the emailed link below."],
    ["only single sign-on", true, false, "Use “Continue with Steward ID” below."],
    ["neither", false, false, "Sign in another way, or tell your administrator."],
  ])(
    "tells a new owner who tried Google what works, with %s on",
    async (_what, sso, mail, next) => {
      vi.stubEnv("AUTH0_ISSUER", sso ? "https://id.example.test" : "");
      vi.stubEnv("AUTH0_CLIENT_ID", "id");
      vi.stubEnv("AUTH0_CLIENT_SECRET", "secret");
      vi.stubEnv("RESEND_API_KEY", mail ? "re_test" : "");

      const page = await SignInPage({
        searchParams: Promise.resolve({ error: "OAuthAccountNotLinked" }),
      });

      const html = renderToStaticMarkup(page).replaceAll("&quot;", '"');
      expect(html).toContain(`That address is not connected to Google here. ${next}`);
    },
  );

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
