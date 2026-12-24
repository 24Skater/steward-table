import KitchenPage from "@/app/(kitchen)/kitchen/[slug]/page";
import { GET as kitchenStream } from "@/app/api/sse/kitchen/[slug]/route";
import { GET as ordersStream } from "@/app/api/sse/orders/route";
import { POST as cancelOrder } from "@/app/api/storefront/orders/[orderId]/cancel/route";
import { POST as guestOrder } from "@/app/api/storefront/orders/route";
import { POST as stripeCheckout } from "@/app/api/storefront/stripe/checkout/route";
import { POST as stripeWebhook } from "@/app/api/webhooks/stripe/route";
import SignInPage from "@/app/auth/sign-in/page";
import { authConfig } from "@/lib/auth/config";
import { mayMessageGuest } from "@/lib/notifications/guest-limits";
import { withinLimits } from "@/lib/rate-limit";
import { NextRequest } from "next/server";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  type Church,
  cleanUp,
  makeChurch,
  makeUser,
  params,
  post,
  raw,
  sessionFor,
} from "./two-churches";

const mocks = vi.hoisted(() => {
  process.env.RESEND_API_KEY = "re_test";
  return {
    session: null as unknown,
    headers: new Headers(),
    send: vi.fn(),
    sms: vi.fn(),
    checkout: vi.fn(),
    event: vi.fn(),
  };
});
vi.mock("@/lib/auth", () => ({ auth: async () => mocks.session }));
vi.mock("next/headers", () => ({ headers: async () => mocks.headers }));
// No test here reaches Resend, Twilio or Stripe.
vi.mock("resend", () => ({ Resend: vi.fn(() => ({ emails: { send: mocks.send } })) }));
vi.mock("@/lib/sms", async (original) => ({
  ...(await original<typeof import("@/lib/sms")>()),
  sendSms: mocks.sms,
}));
vi.mock("@/lib/stripe/client", () => ({
  getStripeForChurch: async () => ({
    checkout: { sessions: { create: mocks.checkout } },
    webhooks: { constructEvent: mocks.event },
  }),
  getStripeWebhookSecret: async () => "whsec_test",
}));

const run = Date.now();
let count = 0;
const address = () => `guest-${run}-${++count}@example.org`;
const number = () => `555${String(run).slice(-6)}${++count}`;
/** Effects run after the answer; long enough for one that should not have. */
const settle = () => new Promise((done) => setTimeout(done, 700));
const sentTo = (to: string) => mocks.send.mock.calls.filter(([mail]) => mail.to === to);

describe.skipIf(!process.env.DATABASE_URL)("messages to guests", () => {
  let church: Church;
  let viewerId: string;
  let ownerId: string;

  beforeAll(async () => {
    process.env.NEXTAUTH_SECRET = "test-secret";
    church = await makeChurch();
    viewerId = (await makeUser("viewer")).id;
    ownerId = (await makeUser("owner")).id;
    const { churchId } = church;
    await raw.membership.create({ data: { userId: viewerId, churchId, roles: ["VIEWER"] } });
    await raw.membership.create({ data: { userId: ownerId, churchId, roles: ["OWNER"] } });
    await raw.kitchen.create({ data: { churchId, name: "Main", slug: "main", isDefault: true } });
  });
  beforeEach(() => {
    mocks.session = null;
    mocks.send.mockReset().mockResolvedValue({ data: { id: "email" } });
    mocks.sms.mockReset().mockResolvedValue({ success: true });
    mocks.checkout.mockReset().mockResolvedValue({ id: "cs", url: "https://pay.test/s" });
  });
  afterAll(async () => {
    await raw.verificationToken.deleteMany({ where: { identifier: { startsWith: "limit:" } } });
    await cleanUp();
  });

  const cart = (over: Record<string, unknown>) => ({
    churchSlug: church.slug,
    customerName: "Guest",
    items: [
      {
        itemId: church.itemId,
        catalogId: church.catalogId,
        itemName: "Plate",
        quantity: 1,
        basePrice: 1000,
        modifiers: [],
        totalPrice: 1000,
      },
    ],
    expectedTotal: 1000,
    ...over,
  });

  async function order(over: Record<string, unknown>) {
    const res = await guestOrder(post("/api/storefront/orders", cart(over)));
    expect(res.status).toBe(201);
    const { orderId } = (await res.json()) as { orderId: string };
    return { orderId, res };
  }

  const customerByPhone = (phone: string) =>
    raw.customer.findFirstOrThrow({ where: { churchId: church.churchId, phoneNormalized: phone } });

  describe("an order under a phone number the church already knows", () => {
    async function known() {
      const phone = number();
      const email = address();
      await raw.customer.create({
        data: {
          churchId: church.churchId,
          name: "Pat Known",
          phone,
          phoneNormalized: phone,
          email,
          emailNormalized: email,
        },
      });
      return { phone, email };
    }

    it.each([
      ["a cash order", "cash"],
      ["a card order", "card"],
    ])("changes nothing stored and writes to the address typed: %s", async (_what, how) => {
      const before = await known();
      const typed = address();
      const body = { phone: before.phone, email: typed, customerName: "Sam Typed", smsOptIn: true };
      if (how === "cash") {
        await order({ ...body, paymentMethod: "cash" });
      } else {
        const res = await stripeCheckout(post("/api/storefront/stripe/checkout", cart(body)));
        expect(res.status).toBe(200);
        const orderId = mocks.checkout.mock.calls[0]?.[0].metadata.orderId;
        mocks.event.mockReturnValue({
          type: "checkout.session.completed",
          data: {
            object: {
              id: "cs",
              payment_intent: `pi_${run}_${++count}`,
              amount_total: 1000,
              currency: "usd",
              metadata: { orderId, churchId: church.churchId },
            },
          },
        });
        const hook = await stripeWebhook(
          new NextRequest("http://localhost/api/webhooks/stripe", {
            method: "POST",
            headers: { "stripe-signature": "t" },
            body: JSON.stringify({
              data: { object: { metadata: { orderId, churchId: church.churchId } } },
            }),
          }),
        );
        expect(hook.status).toBe(200);
      }

      await vi.waitFor(() => expect(sentTo(typed)).toHaveLength(1));
      expect(sentTo(typed)[0]?.[0].html).toContain("Sam Typed");
      expect(sentTo(typed)[0]?.[0].html).not.toContain("Pat Known");
      expect(sentTo(before.email)).toEqual([]);
      expect(await customerByPhone(before.phone)).toMatchObject({
        name: "Pat Known",
        email: before.email,
        smsOptIn: false,
      });
      // The guest who asked for texts still gets this order's.
      await vi.waitFor(() => expect(mocks.sms).toHaveBeenCalled());
    });
  });

  describe("limits", () => {
    it("keeps the order and skips the message once one address has had five", async () => {
      const email = address();
      for (let n = 0; n < 5; n++) await order({ email });
      await vi.waitFor(() => expect(sentTo(email)).toHaveLength(5));

      const sixth = await order({ email });
      await settle();
      expect(sentTo(email)).toHaveLength(5);
      const row = await raw.order.findUniqueOrThrow({ where: { id: sixth.orderId } });
      expect(row.status).toBe("SUBMITTED");

      // Canceling it must not be a way to send the sixth after all.
      const cancel = post(`/api/storefront/orders/${sixth.orderId}/cancel`);
      for (const c of sixth.res.cookies.getAll()) cancel.cookies.set(c.name, c.value);
      expect((await cancelOrder(cancel, params({ orderId: sixth.orderId }))).status).toBe(200);
      await settle();
      expect(sentTo(email)).toHaveLength(5);
    });

    const allowed = async (times: number, ask: () => Promise<boolean>) => {
      let yes = 0;
      for (let n = 0; n < times; n++) if (await ask()) yes++;
      return yes;
    };

    it("limits one client, going by the address the nearest proxy added", async () => {
      const ip = `10.0.${run % 250}.1`;
      const from = () => new Headers({ "x-forwarded-for": `${Math.random()}, ${ip}` });
      const yes = await allowed(62, () =>
        mayMessageGuest(from(), `church-${run}-${++count}`, { email: address() }),
      );
      expect(yes).toBe(60);
    });

    it("limits one church", async () => {
      const id = `church-${run}-busy`;
      const yes = await allowed(302, () =>
        mayMessageGuest(new Headers(), id, { email: address() }),
      );
      expect(yes).toBe(300);
    });

    it("lets no more than the limit through at once, and only for an hour", async () => {
      const key = `burst-${run}`;
      const answers = await Promise.all(Array.from({ length: 12 }, () => withinLimits([[key, 5]])));
      expect(answers.filter(Boolean).length).toBeLessThanOrEqual(5);
      await raw.verificationToken.updateMany({
        where: { identifier: `limit:${key}` },
        data: { expires: new Date(Date.now() - 1) },
      });
      expect(await withinLimits([[key, 5]])).toBe(true);
    });

    it("stores no address or number", async () => {
      const email = address();
      await mayMessageGuest(new Headers(), church.churchId, { email });
      const rows = await raw.verificationToken.findMany({
        where: { identifier: { contains: email } },
      });
      expect(rows).toEqual([]);
    });

    it("stops sign-in links to one address after five, and says why", async () => {
      const email = address();
      const ask = () =>
        authConfig.callbacks?.signIn?.({
          user: { email },
          account: { provider: "resend" },
          email: { verificationRequest: true },
        } as never);
      for (let n = 0; n < 5; n++) expect(await ask()).toBe(true);
      expect(await ask()).toBe("/auth/sign-in?error=TooManyLinks");
      mocks.session = null;
      const page = await SignInPage({
        searchParams: Promise.resolve({ error: "TooManyLinks" }),
      });
      expect(renderToStaticMarkup(page)).toContain("Too many sign-in links");
    });
  });

  describe("somebody who may only view", () => {
    async function confirmed() {
      const { orderId } = await order({ customerName: "Private Person" });
      await raw.order.update({ where: { id: orderId }, data: { status: "CONFIRMED" } });
      return orderId;
    }

    it("gets no kitchen stream, and moves no order by asking", async () => {
      const orderId = await confirmed();
      mocks.session = await sessionFor(viewerId);
      const res = await kitchenStream(
        new NextRequest("http://localhost/api/sse/kitchen/main"),
        params({ slug: "main" }),
      );
      expect(res.status).toBe(403);
      await settle();
      expect((await raw.order.findUniqueOrThrow({ where: { id: orderId } })).status).toBe(
        "CONFIRMED",
      );
    });

    it("is told so on the kitchen page", async () => {
      mocks.session = await sessionFor(viewerId);
      const page = await KitchenPage({ params: Promise.resolve({ slug: "main" }) });
      expect(renderToStaticMarkup(page)).toContain("Your role does not include the kitchen");
    });

    it("gets no names from the order stream, and neither does anyone", async () => {
      await confirmed();
      for (const userId of [viewerId, ownerId]) {
        mocks.session = await sessionFor(userId);
        const stop = new AbortController();
        const res = await ordersStream(
          new NextRequest("http://localhost/api/sse/orders", { signal: stop.signal }),
        );
        const reader = res.body?.getReader();
        const first = new TextDecoder().decode((await reader?.read())?.value);
        stop.abort();
        expect(first).toContain("newOrders");
        expect(first).not.toContain("Private Person");
      }
    });
  });
});
