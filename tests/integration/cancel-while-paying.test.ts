import { POST as cancel } from "@/app/api/storefront/orders/[orderId]/cancel/route";
import { POST as stripeCheckout } from "@/app/api/storefront/stripe/checkout/route";
import { POST as stripeWebhook } from "@/app/api/webhooks/stripe/route";
import { InvalidTransitionError, transition } from "@/lib/orders/transitions";
import type { OrderStatus } from "@prisma/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { type Church, cleanUp, makeChurch, params, post, raw } from "./two-churches";

const stripe = vi.hoisted(() => ({
  // What Stripe has on its side: one refund per idempotency key.
  refunds: new Map<string, { id: string; payment_intent: string; amount: number }>(),
  create: vi.fn(),
  expire: vi.fn(),
  sessions: 0,
  told: vi.fn(),
}));
vi.mock("@/lib/auth", () => ({ auth: async () => null }));
vi.mock("@/lib/notifications/email", () => ({
  sendOrderNotification: stripe.told,
  sendStaffNewOrderEmail: vi.fn(),
}));
// No test here reaches Stripe.
vi.mock("@/lib/stripe/client", () => ({
  getStripeForChurch: async () => ({
    checkout: {
      sessions: {
        create: async () => ({ id: `cs_${++stripe.sessions}`, url: "https://pay.test/s" }),
        expire: stripe.expire,
      },
    },
    refunds: { create: stripe.create },
    webhooks: { constructEvent: (body: string) => JSON.parse(body) },
  }),
  getStripeWebhookSecret: async () => "whsec_test",
}));

const ROUNDS = 15;
const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));
// The queued side effects are not awaited by the request that queues them: wait for what they do.
const eventually = (check: () => unknown) => vi.waitFor(check, { timeout: 10_000, interval: 25 });

async function refundAtStripe(
  body: { payment_intent: string; amount?: number },
  options?: { idempotencyKey?: string },
) {
  const key = options?.idempotencyKey ?? `none-${Math.random()}`;
  // With no amount, Stripe gives back whatever is left of the charge.
  const id = `re_${stripe.refunds.size + 1}`;
  const made = stripe.refunds.get(key) ?? { id, amount: 1000, ...body };
  stripe.refunds.set(key, made);
  return made;
}

const refundedAtStripe = (intent: string) =>
  [...stripe.refunds.values()].filter((r) => r.payment_intent === intent);

describe.skipIf(!process.env.DATABASE_URL)("canceling while paying", () => {
  let church: Church;

  beforeAll(async () => {
    process.env.NEXTAUTH_SECRET = "test-secret";
    church = await makeChurch();
  });
  afterAll(async () => {
    await raw.refund.deleteMany({ where: { order: { churchId: church.churchId } } });
    await cleanUp();
  });
  beforeEach(() => {
    stripe.create.mockReset().mockImplementation(refundAtStripe);
    stripe.expire.mockReset().mockResolvedValue({});
    stripe.told.mockReset();
  });

  async function placed() {
    const res = await stripeCheckout(
      post("/api/storefront/stripe/checkout", {
        churchSlug: church.slug,
        customerName: "Guest",
        items: [{ itemId: church.itemId, catalogId: church.catalogId, quantity: 1, modifiers: [] }],
        expectedTotal: 1000,
      }),
    );
    expect(res.status).toBe(200);
    const { url: _url, sessionId } = await res.json();
    const cookie = res.cookies.getAll()[0];
    const orderId = cookie?.name.replace("order_pass_", "") as string;
    return { orderId, sessionId, cookie: `${cookie?.name}=${cookie?.value}` };
  }

  type Placed = Awaited<ReturnType<typeof placed>>;

  const guestCancel = ({ orderId, cookie }: Placed) =>
    cancel(
      post(`/api/storefront/orders/${orderId}/cancel`, undefined, { cookie }),
      params({ orderId }),
    );

  function notice(type: string, orderId: string) {
    const metadata = { orderId, churchId: church.churchId };
    const object = {
      metadata,
      amount_total: 1000,
      currency: "usd",
      payment_intent: `pi_${orderId}`,
    };
    const event = { id: `evt_${type}_${orderId}`, type, data: { object } };
    return stripeWebhook(post("/api/webhooks/stripe", event, { "stripe-signature": "sig" }));
  }
  const paid = (orderId: string) => notice("checkout.session.completed", orderId);

  const row = (id: string) =>
    raw.order.findUniqueOrThrow({
      where: { id },
      include: { payments: true, refunds: true, events: { orderBy: { createdAt: "asc" } } },
    });

  async function expectRefundedOnce(orderId: string) {
    const order = await row(orderId);
    expect(order.status).toBe("CANCELED");
    expect(order.payments.map((p) => p.status)).toEqual(["REFUNDED"]);
    expect(order.refunds.map((r) => [r.amount, r.status])).toEqual([[1000, "COMPLETED"]]);
    expect(refundedAtStripe(`pi_${orderId}`)).toHaveLength(1);
    expect(order.events.some((e) => e.toStatus === "IN_KITCHEN")).toBe(false);
  }

  const toldOfRefund = (orderId: string) =>
    stripe.told.mock.calls.filter(([id, what]) => id === orderId && what === "PAYMENT_REFUNDED");

  it("refunds a payment for a canceled order once, however often Stripe says so", async () => {
    const order = await placed();
    expect((await guestCancel(order)).status).toBe(200);

    for (let i = 0; i < 3; i++) expect((await paid(order.orderId)).status).toBe(200);

    await expectRefundedOnce(order.orderId);
    await eventually(() => expect(toldOfRefund(order.orderId)).toHaveLength(1));
  });

  it.each([
    ["the refund call fails", async () => Promise.reject(new Error("Stripe is down"))],
    [
      "the refund is made but the answer is lost",
      async (...args: Parameters<typeof refundAtStripe>) => {
        await refundAtStripe(...args);
        throw new Error("connection reset");
      },
    ],
    [
      "Stripe says it was already refunded",
      async (...args: Parameters<typeof refundAtStripe>) => {
        await refundAtStripe(...args);
        throw Object.assign(new Error("already"), { code: "charge_already_refunded" });
      },
    ],
  ])("still refunds exactly once when %s", async (_what, firstAttempt) => {
    const order = await placed();
    await guestCancel(order);
    stripe.create.mockImplementationOnce(firstAttempt);

    const first = await paid(order.orderId);
    if (first.status !== 200) expect((await paid(order.orderId)).status).toBe(200);

    await expectRefundedOnce(order.orderId);
  });

  it("gives back what is left when part was already refunded in Stripe", async () => {
    const order = await placed();
    await guestCancel(order);
    // $6 of the $10 was refunded by hand in the Stripe dashboard.
    stripe.create.mockImplementationOnce(async () => ({ id: "re_rest", amount: 400 }));

    expect((await paid(order.orderId)).status).toBe(200);

    const after = await row(order.orderId);
    expect(after.refunds.map((r) => [r.amount, r.externalId])).toEqual([[400, "re_rest"]]);
    expect(stripe.create).toHaveBeenCalledWith(
      { payment_intent: `pi_${order.orderId}` },
      expect.objectContaining({ idempotencyKey: `order-refund-${after.payments[0]?.id}` }),
    );
  });

  it("refunds a card that was declined first and then went through", async () => {
    const order = await placed();
    await notice("payment_intent.payment_failed", order.orderId);
    await guestCancel(order);

    expect((await paid(order.orderId)).status).toBe(200);

    await expectRefundedOnce(order.orderId);
  });

  it("closes the payment page when the guest cancels", async () => {
    const order = await placed();
    stripe.expire.mockRejectedValueOnce(new Error("already complete"));
    const other = await placed();

    expect((await guestCancel(order)).status).toBe(200);
    expect((await guestCancel(other)).status).toBe(200);

    expect(stripe.expire.mock.calls.map(([id]) => id)).toEqual([order.sessionId, other.sessionId]);
  });

  it("writes one history entry per step when one event arrives many times at once", async () => {
    for (let i = 0; i < 4; i++) {
      const { orderId } = await placed();

      const answers = await Promise.all(Array.from({ length: 5 }, () => paid(orderId)));

      expect(answers.map((a) => a.status)).toEqual([200, 200, 200, 200, 200]);
      const order = await row(orderId);
      expect(order.events.map((e) => e.toStatus)).toEqual(["SUBMITTED", "CONFIRMED"]);
    }
  }, 60_000);

  it("never leaves a guest charged, canceled and not refunded", async () => {
    let canceledRounds = 0;
    for (let i = 0; i < ROUNDS; i++) {
      const order = await placed();
      // Spread the cancel across the whole of the webhook's work.
      // The first round cancels before paying, so that at least one cancel wins on any machine.
      const early = i === 0 ? await guestCancel(order) : null;
      const [canceled, notified] = await Promise.all([
        early ?? pause((i % 15) * 2).then(() => guestCancel(order)),
        paid(order.orderId),
      ]);
      expect(notified.status).toBe(200);
      expect([200, 409]).toContain(canceled.status);

      if (canceled.status === 200) {
        canceledRounds++;
        await eventually(() => expectRefundedOnce(order.orderId));
      }
      const after = await row(order.orderId);
      if (canceled.status === 200) {
        expect(after.events.map((e) => e.toStatus)).not.toContain("CONFIRMED");
      } else {
        expect(after.status).toBe("CONFIRMED");
        expect(after.payments.map((p) => p.status)).toEqual(["CAPTURED"]);
      }
    }
    expect(canceledRounds).toBeGreaterThan(0);
  }, 60_000);

  it("never cancels an order and sends it to the kitchen at the same time", async () => {
    for (let i = 0; i < ROUNDS; i++) {
      const { orderId } = await placed();
      await paid(orderId);

      const moves: OrderStatus[] = ["IN_KITCHEN", "CANCELED", "IN_KITCHEN", "CANCELED"];
      const done = await Promise.allSettled(moves.map((to) => transition(orderId, to)));

      for (const result of done) {
        if (result.status === "rejected") {
          expect(result.reason).toBeInstanceOf(InvalidTransitionError);
        }
      }
      const order = await row(orderId);
      // Each step starts where the one before it ended, and the order is where the last one left it.
      const steps = order.events.map((e) => [e.fromStatus, e.toStatus]);
      steps.slice(1).forEach(([from], at) => expect(from).toBe(steps[at]?.[1]));
      expect(order.status).toBe(steps.at(-1)?.[1]);
    }
  }, 60_000);
});
