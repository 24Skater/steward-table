import { GET as catalogRedirect } from "@/app/api/catalog/route";
import { POST as volunteerLink } from "@/app/api/fundraisers/[catalogId]/volunteer-links/route";
import { POST as magicLink } from "@/app/api/storefront/[churchSlug]/orders/[orderId]/magic-link/route";
import { POST as guestOrder } from "@/app/api/storefront/orders/route";
import { POST as stripeCheckout } from "@/app/api/storefront/stripe/checkout/route";
import { POST as invite } from "@/app/api/team/invitations/route";
import { GET as signInGet, POST as signInPost } from "@/app/auth/[...nextauth]/route";
import { authConfig } from "@/lib/auth/config";
import { createVolunteerLink } from "@/lib/fundraisers/volunteer-links";
import { sendOrderNotification } from "@/lib/notifications/email";
import { middleware } from "@/middleware";
import { NextRequest } from "next/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type Church,
  cleanUp,
  makeChurch,
  makeUser,
  params,
  raw,
  sessionFor,
} from "./two-churches";

const mocks = vi.hoisted(() => {
  process.env.RESEND_API_KEY = "re_test";
  return {
    session: null as unknown,
    headers: null as Headers | null,
    checkout: vi.fn(),
    email: vi.fn(),
    sms: vi.fn(),
    signIn: vi.fn(),
  };
});
vi.mock("@/lib/auth", () => ({
  auth: async () => mocks.session,
  handlers: { GET: mocks.signIn, POST: mocks.signIn },
}));
vi.mock("next/headers", () => ({
  headers: async () => {
    if (!mocks.headers) throw new Error("outside a request");
    return mocks.headers;
  },
}));
vi.mock("resend", () => ({
  Resend: class {
    emails = { send: mocks.email };
  },
}));
vi.mock("@/lib/sms", () => ({ sendSms: mocks.sms }));
vi.mock("@/lib/stripe/client", () => ({
  getStripeForChurch: async () => ({ checkout: { sessions: { create: mocks.checkout } } }),
  getStripeWebhookSecret: async () => "whsec_test",
}));

const TEMPLATE = "{slug}-table.example.test";
const hostOf = (c: Church) => TEMPLATE.replace("{slug}", c.slug);
/** Where the app thinks it is when it runs in a container. */
const INSIDE = "http://0.0.0.0:3000";

describe.skipIf(!process.env.DATABASE_URL)("a host for each church", () => {
  let a: Church;
  let b: Church;
  let staffA: string;
  let staffB: string;
  const ids = { orderA: "", orderB: "", linkA: "", linkB: "", inviteA: "", inviteB: "" };

  async function seed(church: Church, side: "A" | "B") {
    const user = await makeUser(`owner${side}`);
    await raw.membership.create({
      data: { userId: user.id, churchId: church.churchId, roles: ["OWNER"], status: "ACTIVE" },
    });
    const customer = await raw.customer.create({
      data: { churchId: church.churchId, name: "Guest", phone: "+15550001111" },
    });
    const order = await raw.order.create({
      data: {
        churchId: church.churchId,
        catalogId: church.catalogId,
        customerId: customer.id,
        number: 900,
        channel: "ONLINE",
        fulfillment: "PICKUP",
        status: "SUBMITTED",
        currency: "USD",
        subtotal: 1000,
        tax: 0,
        total: 1000,
        receiptLanguageVersion: 1,
      },
    });
    const link = await createVolunteerLink({
      churchId: church.churchId,
      catalogId: church.catalogId,
      createdById: user.id,
    });
    const token = `invite-${church.slug}`;
    await raw.invitation.create({
      data: {
        churchId: church.churchId,
        email: `new-${church.slug}@example.org`,
        role: "STAFF",
        token,
        status: "PENDING",
        sentById: user.id,
        expiresAt: new Date(Date.now() + 60_000),
      },
    });
    ids[`order${side}`] = order.id;
    ids[`link${side}`] = link.token;
    ids[`invite${side}`] = token;
    return user.id;
  }

  beforeAll(async () => {
    process.env.NEXTAUTH_SECRET = "test-secret";
    a = await makeChurch();
    b = await makeChurch();
    staffA = await seed(a, "A");
    staffB = await seed(b, "B");
  });
  afterAll(async () => {
    vi.unstubAllEnvs();
    await raw.volunteerLink.deleteMany({ where: { churchId: { in: [a.churchId, b.churchId] } } });
    await cleanUp();
  });
  beforeEach(() => {
    vi.unstubAllEnvs();
    vi.stubEnv("PLATFORM_CHURCH_HOST", TEMPLATE);
    vi.stubEnv("NEXTAUTH_URL", "");
    mocks.session = null;
    mocks.headers = null;
    mocks.checkout.mockReset().mockResolvedValue({ id: "cs", url: "https://pay.test/s" });
    mocks.email.mockReset().mockResolvedValue({ data: { id: "em" }, error: null });
    mocks.sms.mockReset().mockResolvedValue({ success: true });
  });

  function visit(host: string, path: string, method = "GET", extra: Record<string, string> = {}) {
    const headers = { host, ...extra };
    return middleware(new NextRequest(`${INSIDE}${path}`, { method, headers }));
  }
  const request = (host: string, path: string, body?: unknown) =>
    new NextRequest(`${INSIDE}${path}`, {
      method: "POST",
      headers: { host },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  const passed = (res: Response) => res.headers.get("x-middleware-next") === "1";

  /** Every way a request names a church, as [what, path for that church]. */
  const ways: [string, (c: Church, side: "A" | "B") => string][] = [
    ["storefront", (c) => `/${c.slug}`],
    ["menu", (c) => `/${c.slug}/menu`],
    ["order page", (c, s) => `/${c.slug}/order/${ids[`order${s}`]}`],
    ["guest sign-in", (c) => `/${c.slug}/auth/verify?token=t&phone=1`],
    ["payment settings", (c) => `/api/storefront/${c.slug}/payment-config`],
    ["cancel an order", (_c, s) => `/api/storefront/orders/${ids[`order${s}`]}/cancel`],
    ["volunteer page", (_c, s) => `/v/${ids[`link${s}`]}`],
    ["volunteer API", (_c, s) => `/api/v/${ids[`link${s}`]}/catalog`],
    ["invitation", (_c, s) => `/invite/${ids[`invite${s}`]}`],
    ["accept invitation", (_c, s) => `/api/invite/${ids[`invite${s}`]}/accept`],
  ];

  describe.each(ways)("%s", (_what, path) => {
    it("is served on the church's own host and nowhere else", async () => {
      expect(passed(await visit(hostOf(a), path(a, "A")))).toBe(true);
      const other = await visit(hostOf(a), path(b, "B"), "GET", { "x-church-slug": b.slug });
      expect(other.status).toBe(404);
    });
  });

  it.each(["evil.test", "table.example.test", "nobody-table.example.test", "0.0.0.0:3000"])(
    "serves no page or sign-in on %s, which is no church's host",
    async (host) => {
      for (const path of ["/", "/auth/sign-in", "/auth/signin/resend", "/orders", "/api/items"]) {
        expect((await visit(host, path, "POST")).status).toBe(404);
      }
    },
  );

  it("does not believe a forwarded host that names somewhere else", async () => {
    const res = await visit(hostOf(a), "/auth/signin/resend", "POST", {
      "x-forwarded-host": "evil.test",
    });
    expect(res.status).toBe(404);
  });

  it("believes no forwarded scheme but http and https", async () => {
    const status = async (proto: string) =>
      (await visit(hostOf(a), "/auth/sign-in", "POST", { "x-forwarded-proto": proto })).status;
    for (const proto of ["https", "http", "HTTPS", ""]) {
      expect(await status(proto)).toBe(200);
    }
    // A list breaks every request that reaches Auth.js, so fail the whole site.
    for (const proto of ["https,http", "https, http", "https://evil.test/x?"]) {
      expect(await status(proto)).toBe(404);
    }
  });

  it("leaves the console, the scheduler and Stripe able to call by any name", async () => {
    for (const path of [
      "/api/internal/provision",
      "/api/cron/no-show-sweep",
      "/api/webhooks/stripe",
    ]) {
      expect(passed(await visit("table-app:3000", path, "POST"))).toBe(true);
    }
  });

  it("runs sign-in on the church's address, not on the one the server listens on", async () => {
    for (const handler of [signInGet, signInPost]) {
      mocks.signIn.mockClear();
      await handler(request(hostOf(a), "/auth/callback/resend?token=t"));
      expect(mocks.signIn.mock.calls[0]?.[0].url).toBe(
        `https://${hostOf(a)}/auth/callback/resend?token=t`,
      );
    }
    vi.stubEnv("PLATFORM_CHURCH_HOST", "");
    await signInPost(request(hostOf(a), "/auth/session"));
    expect(mocks.signIn.mock.calls.at(-1)?.[0].url).toBe(`${INSIDE}/auth/session`);
  });

  it("lets a guest place an order, by cash or by card", async () => {
    for (const path of ["/api/storefront/orders", "/api/storefront/stripe/checkout"]) {
      expect(passed(await visit(hostOf(a), path, "POST"))).toBe(true);
    }
  });

  it("creates no church from a church's host", async () => {
    for (const path of ["/onboarding", "/api/onboarding"]) {
      expect((await visit(hostOf(a), path)).status).toBe(404);
    }
  });

  it("sends a visitor to sign in on the same host", async () => {
    const res = await visit(hostOf(a), "/orders?status=READY");
    expect(res.headers.get("location")).toBe(
      `https://${hostOf(a)}/auth/sign-in?callbackUrl=${encodeURIComponent("/orders?status=READY")}`,
    );
  });

  it("opens the staff app to this church's staff and to no other church's", async () => {
    mocks.session = { user: { id: staffA, memberships: [] } };
    expect(passed(await visit(hostOf(a), "/orders"))).toBe(true);
    mocks.session = { user: { id: staffB, memberships: [] } };
    const refused = await visit(hostOf(a), "/orders");
    expect(refused.status).toBe(403);
    expect(await refused.text()).toContain("/auth/signout");
  });

  it("shuts out somebody whose membership here is no longer active", async () => {
    const gone = await makeUser("gone");
    await raw.membership.create({
      data: { userId: gone.id, churchId: a.churchId, roles: ["STAFF"], status: "REMOVED" },
    });
    mocks.session = { user: { id: gone.id, memberships: [] } };
    expect((await visit(hostOf(a), "/orders")).status).toBe(403);
  });

  it("does not rewrite a church host that looks like a storefront subdomain", async () => {
    // The root is localhost:3000 here, so this template is {slug}.{app host}.
    vi.stubEnv("PLATFORM_CHURCH_HOST", "{slug}.localhost:3000");
    const res = await visit(`${a.slug}.localhost:3000`, `/${a.slug}/menu`);
    expect(res.headers.get("x-middleware-rewrite")).toBeNull();
    expect(passed(res)).toBe(true);
  });

  it("gives a session only the memberships of the host's church", async () => {
    await raw.membership.create({
      data: { userId: staffB, churchId: a.churchId, roles: ["VIEWER"], status: "ACTIVE" },
    });
    const read = async (host: string | null) => {
      mocks.headers = host ? new Headers({ host }) : null;
      const session = await authConfig.callbacks?.session?.({
        session: { user: {} },
        token: { sub: staffB },
      } as never);
      return (session as { user: { memberships: { churchId: string }[] } }).user.memberships.map(
        (m) => m.churchId,
      );
    };
    expect(await read(hostOf(a))).toEqual([a.churchId]);
    expect(await read(hostOf(b))).toEqual([b.churchId]);
    expect(await read("evil.test")).toEqual([]);
    expect(await read(null)).toEqual([]);
    vi.stubEnv("PLATFORM_CHURCH_HOST", "");
    expect((await read(null)).length).toBe(2);
    await raw.membership.deleteMany({ where: { userId: staffB, churchId: a.churchId } });
  });

  const cart = (c: Church) => ({
    churchSlug: c.slug,
    customerName: "Guest",
    expectedTotal: 1000,
    items: [
      {
        itemId: c.itemId,
        catalogId: c.catalogId,
        itemName: "Plate",
        quantity: 1,
        basePrice: 1000,
        modifiers: [],
        totalPrice: 1000,
      },
    ],
  });
  const card = (host: string, c: Church) =>
    stripeCheckout(request(host, "/api/storefront/stripe/checkout", cart(c)));

  it("brings the guest back from Stripe to the church's host, with a secure cookie", async () => {
    const res = await card(hostOf(a), a);
    expect(res.status).toBe(200);
    const sent = mocks.checkout.mock.calls[0]?.[0];
    expect(sent.success_url).toContain(`https://${hostOf(a)}/${a.slug}/checkout/success?`);
    expect(sent.cancel_url).toContain(`https://${hostOf(a)}/${a.slug}/checkout/cancel?`);
    expect(res.headers.get("set-cookie")).toContain("Secure");
  });

  it("takes no card or cash order for another church", async () => {
    expect((await card(hostOf(a), b)).status).toBe(404);
    const cash = await guestOrder(request(hostOf(a), "/api/storefront/orders", cart(b)));
    expect(cash.status).toBe(404);
    expect(mocks.checkout).not.toHaveBeenCalled();
    expect(await raw.order.count({ where: { churchId: b.churchId } })).toBe(1);
  });

  async function links() {
    mocks.session = await sessionFor(staffA);
    const email = `friend-${Date.now()}@example.org`;
    await invite(request(hostOf(a), "/api/team/invitations", { email, role: "STAFF" }));
    const invitation = mocks.email.mock.calls[0]?.[0].html as string;
    const volunteer = await volunteerLink(
      request(hostOf(a), "/x"),
      params({ catalogId: a.catalogId }),
    );
    await raw.order.update({
      where: { id: ids.orderA },
      data: { customer: { update: { email: "guest@example.org" } } },
    });
    mocks.email.mockClear();
    await sendOrderNotification(ids.orderA, "CONFIRMED");
    await magicLink(request(hostOf(a), "/x"), params({ churchSlug: a.slug, orderId: ids.orderA }));
    return {
      invitation,
      volunteer: ((await volunteer.json()) as { url: string }).url,
      order: mocks.email.mock.calls[0]?.[0].html as string,
      text: mocks.sms.mock.calls[0]?.[1] as string,
      catalog: (await catalogRedirect(request(hostOf(a), "/api/catalog"))).headers.get("location"),
    };
  }

  it("puts the church's host in every link it hands out", async () => {
    const own = `https://${hostOf(a)}`;
    const got = await links();
    expect(got.invitation).toContain(`href="${own}/invite/`);
    expect(got.volunteer).toContain(`${own}/v/`);
    expect(got.order).toContain(`href="${own}/${a.slug}/order/${ids.orderA}"`);
    expect(got.text).toContain(`${own}/${a.slug}/auth/verify?token=`);
    expect(got.catalog).toBe(`${own}/api/catalogs`);
  });

  describe("self-hosted, with no PLATFORM_CHURCH_HOST", () => {
    beforeEach(() => {
      vi.stubEnv("PLATFORM_CHURCH_HOST", "");
      vi.stubEnv("NEXTAUTH_URL", "http://church.test");
    });

    it("serves every church on the one host, as before", async () => {
      for (const [, path] of ways.filter(([what]) => what !== "cancel an order")) {
        expect((await visit("church.test", path(b, "B"))).status).toBe(200);
      }
      const res = await visit("church.test", "/orders");
      expect(res.headers.get("location")).toBe(
        `${INSIDE}/auth/sign-in?callbackUrl=${encodeURIComponent("/orders")}`,
      );
    });

    it("uses NEXTAUTH_URL for Stripe and every link, and the same cookie", async () => {
      const res = await card("church.test", a);
      expect(mocks.checkout.mock.calls[0]?.[0].success_url).toContain(
        `http://church.test/${a.slug}/checkout/success?`,
      );
      expect(res.headers.get("set-cookie")).not.toContain("Secure");
      const got = await links();
      expect(got.volunteer).toContain("http://church.test/v/");
      expect(got.order).toContain(`href="http://church.test/${a.slug}/order/`);
      expect(got.text).toContain(`http://church.test/${a.slug}/auth/verify?token=`);
      expect(got.catalog).toBe("http://church.test/api/catalogs");
    });
  });
});
