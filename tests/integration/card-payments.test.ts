import { POST as staffOrder } from "@/app/api/orders/route";
import { GET as timeSlots } from "@/app/api/storefront/[churchSlug]/time-slots/route";
import { POST as guestOrder } from "@/app/api/storefront/orders/route";
import { POST as stripeCheckout } from "@/app/api/storefront/stripe/checkout/route";
import { POST as stripeWebhook } from "@/app/api/webhooks/stripe/route";
import { tellStripeKeyRefused } from "@/lib/notifications/stripe-key";
import { NextRequest } from "next/server";
import Stripe from "stripe";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { type Church, cleanUp, makeChurch, makeUser, params, post, raw } from "./two-churches";

const mocks = vi.hoisted(() => ({ session: null as unknown, checkout: vi.fn(), event: vi.fn() }));
vi.mock("@/lib/auth", () => ({ auth: async () => mocks.session }));
// No test here reaches Stripe.
vi.mock("@/lib/stripe/client", () => ({
  getStripeForChurch: async () => ({
    checkout: { sessions: { create: mocks.checkout } },
    webhooks: { constructEvent: mocks.event },
  }),
  getStripeWebhookSecret: async () => "whsec_test",
}));

describe.skipIf(!process.env.DATABASE_URL)("card payments", () => {
  let church: Church;
  let other: Church;

  beforeAll(async () => {
    process.env.NEXTAUTH_SECRET = "test-secret";
    church = await makeChurch();
    other = await makeChurch();
  });
  afterAll(cleanUp);
  beforeEach(() => {
    mocks.checkout.mockReset().mockResolvedValue({ id: "cs_test", url: "https://pay.test/s" });
  });

  const address = { line1: "1 St", city: "T", region: "R", postalCode: "00000", country: "US" };
  const line = (over: Record<string, unknown> = {}) => ({
    itemId: church.itemId,
    catalogId: church.catalogId,
    itemName: "Plate",
    quantity: 2,
    basePrice: 1000,
    modifiers: [],
    totalPrice: 2000,
    ...over,
  });
  const cart = (over: Record<string, unknown> = {}) => ({
    churchSlug: church.slug,
    customerName: "Guest",
    items: [line()],
    expectedTotal: 2000,
    ...over,
  });

  const checkout = (body: unknown) => stripeCheckout(post("/api/storefront/stripe/checkout", body));

  const orderRow = (id: string) =>
    raw.order.findUniqueOrThrow({
      where: { id },
      include: { payments: true, deliveryInfo: true, events: true },
    });

  /** A DRAFT card order, and what Stripe was asked to charge for it. */
  async function placed(over: Record<string, unknown> = {}) {
    const res = await checkout(cart(over));
    expect(res.status).toBe(200);
    const [{ line_items, metadata }] = mocks.checkout.mock.calls.at(-1) ?? [];
    const charged = (line_items as { quantity: number; price_data: { unit_amount: number } }[])
      .map((item) => item.quantity * item.price_data.unit_amount)
      .reduce((a, b) => a + b, 0);
    return { orderId: metadata.orderId as string, charged };
  }

  async function notice(type: string, orderId: string) {
    const metadata = { orderId, churchId: church.churchId };
    const object = { metadata, amount_total: 2000, currency: "usd", payment_intent: "pi_1" };
    mocks.event.mockReturnValue({ id: `evt_${orderId}`, type, data: { object } });
    return stripeWebhook(
      post(
        "/api/webhooks/stripe",
        { type, data: { object: { metadata } } },
        { "stripe-signature": "sig" },
      ),
    );
  }

  it("charges exactly what the order records, fee and tip included", async () => {
    const { orderId, charged } = await placed({
      fulfillment: "DELIVERY",
      zoneId: church.zoneId,
      deliveryAddress: address,
      tip: 150,
      expectedTotal: 2450,
    });

    const order = await orderRow(orderId);
    expect(charged).toBe(2450);
    expect(order.total).toBe(charged);
    expect(order.payments[0]?.amount).toBe(charged);
  });

  it("places a free order without going to Stripe, cash or no cash", async () => {
    const free = await makeChurch();
    await raw.item.update({ where: { id: free.itemId }, data: { defaultPrice: 0 } });
    await raw.churchSettings.update({
      where: { churchId: free.churchId },
      data: { acceptCash: false },
    });
    const items = [line({ itemId: free.itemId, catalogId: free.catalogId, basePrice: 0 })];

    const res = await checkout(cart({ churchSlug: free.slug, items, expectedTotal: 0 }));

    expect(res.status).toBe(200);
    expect(mocks.checkout).not.toHaveBeenCalled();
    const order = await raw.order.findFirstOrThrow({
      where: { churchId: free.churchId },
      include: { payments: true },
    });
    expect(order.status).toBe("SUBMITTED");
    expect(order.payments[0]).toMatchObject({ method: "PAY_ON_PICKUP", amount: 0 });
    expect((await res.json()).url).toContain(`/${free.slug}/checkout/success?orderId=${order.id}`);
    expect(res.headers.get("set-cookie")).toContain(order.id);
  });

  it("makes one order and one payment page of a checkout sent twice, even at once", async () => {
    const slots = await makeChurch();
    await raw.churchSettings.update({
      where: { churchId: slots.churchId },
      data: { brandTokens: { maxOrdersPerSlot: 1 } },
    });
    const items = [line({ itemId: slots.itemId, catalogId: slots.catalogId })];
    const scheduledFor = `${new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0, 10)}T12:00:00`;
    const sent = cart({ churchSlug: slots.slug, items, scheduledFor, clientRequestId: "key-1" });

    const both = await Promise.all([checkout(sent), checkout(sent)]);
    const again = await checkout(sent);

    expect([...both, again].map((res) => res.status)).toEqual([200, 200, 200]);
    expect(await raw.order.count({ where: { churchId: slots.churchId } })).toBe(1);
    // Stripe hands the same page back for the same key and the same request.
    const [first, ...rest] = mocks.checkout.mock.calls;
    expect(rest).toEqual([first, first]);
    expect(first?.[1]).toEqual({ idempotencyKey: expect.stringContaining("checkout-") });
  });

  it("sends a repeat of a paid checkout to the order, and of an ended one back", async () => {
    const sent = cart({ clientRequestId: "key-paid" });
    await checkout(sent);
    const order = await raw.order.findFirstOrThrow({
      where: { churchId: church.churchId, clientRequestId: "key-paid" },
    });
    await raw.order.update({ where: { id: order.id }, data: { status: "CONFIRMED" } });
    mocks.checkout.mockClear();

    const paid = await checkout(sent);
    expect((await paid.json()).url).toContain(`/checkout/success?orderId=${order.id}`);
    expect(paid.headers.get("set-cookie")).toContain(order.id);

    await raw.order.update({ where: { id: order.id }, data: { status: "CANCELED" } });
    const ended = await checkout(sent);
    expect(ended.status).toBe(409);
    expect((await ended.json()).error).toContain("Reload");
    expect(mocks.checkout).not.toHaveBeenCalled();
  });

  it("gives the pickup place back once an unpaid payment page has expired", async () => {
    const slots = await makeChurch();
    await raw.churchSettings.update({
      where: { churchId: slots.churchId },
      data: { brandTokens: { maxOrdersPerSlot: 1 } },
    });
    const items = [line({ itemId: slots.itemId, catalogId: slots.catalogId })];
    const day = new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0, 10);
    const sent = cart({ churchSlug: slots.slug, items, scheduledFor: `${day}T12:00:00` });
    const noonFree = async () => {
      const url = new NextRequest(`http://localhost:3000/x?date=${day}`);
      const { slots: listed } = await (
        await timeSlots(url, params({ churchSlug: slots.slug }))
      ).json();
      return listed.find((s: { value: string }) => s.value.endsWith("12:00:00")).available;
    };
    const { churchId } = slots;
    const age = (minutes: number) =>
      raw.order.updateMany({
        where: { churchId },
        data: { createdAt: new Date(Date.now() - minutes * 60_000) },
      });

    expect((await checkout(sent)).status).toBe(200);
    const order = await raw.order.findFirstOrThrow({ where: { churchId } });
    const [{ expires_at }] = mocks.checkout.mock.calls.at(-1) ?? [];
    expect(expires_at).toBe(Math.floor(order.createdAt.getTime() / 1000) + 40 * 60);

    await age(30);
    expect(await noonFree()).toBe(false);
    await age(44);
    expect(await noonFree()).toBe(false);
    expect((await checkout(sent)).status).toBe(422);
    await age(46);
    expect(await noonFree()).toBe(true);
    // A payment that settled but whose order is stuck in DRAFT keeps its place.
    await raw.payment.updateMany({ where: { orderId: order.id }, data: { status: "CAPTURED" } });
    expect(await noonFree()).toBe(false);
    await raw.payment.updateMany({ where: { orderId: order.id }, data: { status: "PENDING" } });
    expect((await checkout(sent)).status).toBe(200);

    // Only a card checkout is walked away from: these two keep their place for good.
    await raw.order.updateMany({ where: { churchId }, data: { status: "CANCELED" } });
    await raw.order.update({ where: { id: order.id }, data: { status: "SUBMITTED" } });
    await age(600);
    expect(await noonFree()).toBe(false);
    await raw.order.update({ where: { id: order.id }, data: { status: "DRAFT" } });
    await raw.payment.updateMany({ where: { orderId: order.id }, data: { method: "CASH" } });
    expect(await noonFree()).toBe(false);
  });

  it("takes nothing about who took or paid for a free order from the guest", async () => {
    const free = await makeChurch();
    await raw.item.update({ where: { id: free.itemId }, data: { defaultPrice: 0 } });
    const somebody = await makeUser("somebody");
    const items = [line({ itemId: free.itemId, catalogId: free.catalogId, basePrice: 0 })];
    const forged = { takenById: somebody.id, takenByName: "Pastor", markPaidCash: true };

    const res = await checkout(cart({ churchSlug: free.slug, items, expectedTotal: 0, ...forged }));

    expect(res.status).toBe(200);
    const order = await raw.order.findFirstOrThrow({
      where: { churchId: free.churchId },
      include: { payments: true },
    });
    expect(order).toMatchObject({ takenById: null, takenByName: null });
    expect(order.payments[0]?.status).toBe("PENDING");
  });

  /** A church with room for one order at noon, and a card checkout for that time. */
  async function oneAtNoon(key: string) {
    const slots = await makeChurch();
    await raw.churchSettings.update({
      where: { churchId: slots.churchId },
      data: { brandTokens: { maxOrdersPerSlot: 1 } },
    });
    const items = [line({ itemId: slots.itemId, catalogId: slots.catalogId })];
    const day = new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0, 10);
    const sent = cart({
      churchSlug: slots.slug,
      items,
      scheduledFor: `${day}T12:00:00`,
      email: "ana@example.org",
      clientRequestId: key,
    });
    const saved = () =>
      raw.order.findFirstOrThrow({
        where: { churchId: slots.churchId, clientRequestId: key },
        include: { payments: true },
      });
    const payCash = () =>
      guestOrder(
        post("/api/storefront/orders", { ...sent, paymentMethod: "cash", clientRequestId: null }),
      );
    return { churchId: slots.churchId, sent, saved, payCash };
  }

  const refusal = (name: keyof typeof Stripe.errors, raw: Record<string, unknown> = {}) =>
    new (Stripe.errors[name] as typeof Stripe.errors.StripeAPIError)({
      type: "api_error",
      message: "refused",
      requestId: "req_1",
      ...raw,
    } as never);

  async function refused(key: string, error: Error) {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.checkout.mockRejectedValueOnce(error);
    const church = await oneAtNoon(key);
    const res = await checkout(church.sent);
    const logged = [...log.mock.calls];
    log.mockRestore();
    return { ...church, res, logged, answer: (await res.json()).error as string };
  }

  it.each([
    "StripeInvalidRequestError",
    "StripeAuthenticationError",
    "StripePermissionError",
  ] as const)("gives the order up, and its place, on %s", async (name) => {
    const { res, answer, saved, payCash, churchId, logged } = await refused(
      `no-page-${name}`,
      refusal(name, { param: "expires_at" }),
    );

    expect(res.status).toBe(409);
    expect(answer).toBe("Reload the page and order again.");
    expect((await saved()).status).toBe("CANCELED");
    expect(await raw.emailLog.count({ where: { churchId } })).toBe(0);
    expect((await payCash()).status).toBe(201);
    expect(logged[0]?.[1]).toMatchObject({ churchId, requestId: "req_1", param: "expires_at" });
  });

  it("asks for the email again, and takes the corrected form to payment", async () => {
    const error = refusal("StripeInvalidRequestError", { param: "customer_email" });
    const { res, answer, sent } = await refused("bad-email", error);
    expect(res.status).toBe(400);
    expect(answer).toBe("Check your email address and try again.");

    const corrected = { ...sent, email: "ana@example.com", clientRequestId: "good-email" };
    expect((await checkout(corrected)).status).toBe(200);
  });

  it("keeps the order while its payment page is still opening", async () => {
    const error = refusal("StripeInvalidRequestError", { code: "idempotency_key_in_use" });
    const { res, answer, saved } = await refused("in-use", error);
    expect(res.status).toBe(409);
    expect(answer).toBe("Your payment page is opening. Try again in a moment.");
    expect((await saved()).status).toBe("DRAFT");
  });

  it.each(["StripeConnectionError", "StripeAPIError", "StripeRateLimitError"] as const)(
    "keeps the order on %s, for a page may exist",
    async (name) => {
      const { res, saved } = await refused(`maybe-${name}`, refusal(name));
      expect(res.status).toBe(409);
      expect((await saved()).status).toBe("DRAFT");
    },
  );

  it("keeps an order whose payment page is already open, whatever Stripe says later", async () => {
    const { sent, saved } = await oneAtNoon("opened");
    expect((await checkout(sent)).status).toBe(200);
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    mocks.checkout.mockRejectedValueOnce(refusal("StripeAuthenticationError"));

    expect((await checkout(sent)).status).toBe(409);

    expect((await saved()).status).toBe("DRAFT");
    log.mockRestore();
  });

  it("tells the church once a day that Stripe refuses its key, however many guests try", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const { sent, churchId } = await oneAtNoon("key-refused");
    const attempt = (name: keyof typeof Stripe.errors, key: string) => {
      mocks.checkout.mockRejectedValueOnce(refusal(name));
      // No pickup time: the connection error rightly leaves its draft holding the only place.
      return checkout({ ...sent, scheduledFor: null, clientRequestId: key });
    };
    const told = () => raw.notification.findMany({ where: { churchId } });

    await attempt("StripeInvalidRequestError", "k0");
    await attempt("StripeConnectionError", "k1");
    expect(await told()).toHaveLength(0);

    await attempt("StripeAuthenticationError", "k5");
    await attempt("StripePermissionError", "k6");
    expect(await told()).toEqual([
      expect.objectContaining({
        type: "stripe_key_refused",
        userId: null,
        link: "/settings/payment",
      }),
    ]);

    await raw.notification.updateMany({
      where: { churchId },
      data: { createdAt: new Date(Date.now() - 25 * 3_600_000) },
    });
    await attempt("StripeAuthenticationError", "k7");
    expect(await told()).toHaveLength(2);
    log.mockRestore();
  });

  it("tells it once when many guests are refused at the same moment", async () => {
    const { churchId } = await oneAtNoon("key-at-once");
    await Promise.all(Array.from({ length: 8 }, () => tellStripeKeyRefused(churchId)));
    expect(await raw.notification.count({ where: { churchId } })).toBe(1);
  });

  it("does not hide an error that is not Stripe's", async () => {
    mocks.checkout.mockRejectedValueOnce(new Error("disk full"));
    await expect(checkout(cart())).rejects.toThrow("disk full");
  });

  it("counts the page's life from when the order was saved, however late it is asked", async () => {
    const sent = cart({ clientRequestId: "key-late" });
    await checkout(sent);
    const { id } = await raw.order.findFirstOrThrow({
      where: { churchId: church.churchId, clientRequestId: "key-late" },
    });
    const createdAt = new Date(Date.now() - 30 * 60_000);
    await raw.order.update({ where: { id }, data: { createdAt } });

    await checkout(sent);

    const [{ expires_at }] = mocks.checkout.mock.calls.at(-1) ?? [];
    expect(expires_at).toBe(Math.floor(createdAt.getTime() / 1000) + 40 * 60);
  });

  it("keeps who to tell once the payment page is open", async () => {
    const typed = { customerName: "Ana", email: "ana@example.org", phone: "5550001111" };
    const { orderId } = await placed({ ...typed, smsOptIn: true });
    expect((await orderRow(orderId)).payments[0]?.metadata).toEqual({
      contactName: "Ana",
      contactEmail: "ana@example.org",
      contactPhone: "5550001111",
      smsOptIn: true,
      checkoutSessionId: "cs_test",
    });
  });

  it.each(["PICKUP", "DINE_IN"])("charges no delivery fee for %s", async (fulfillment) => {
    const { orderId, charged } = await placed({ fulfillment, zoneId: church.zoneId });

    expect(charged).toBe(2000);
    expect((await orderRow(orderId)).total).toBe(2000);
  });

  it("charges this church's zone for the postcode, whatever zone is named", async () => {
    const { orderId, charged } = await placed({
      fulfillment: "DELIVERY",
      zoneId: other.zoneId,
      deliveryAddress: address,
      expectedTotal: 2300,
    });

    expect(charged).toBe(2300);
    expect((await orderRow(orderId)).deliveryInfo?.zoneId).toBe(church.zoneId);
  });

  it("confirms a DRAFT order once it is paid", async () => {
    const { orderId } = await placed();
    expect((await orderRow(orderId)).status).toBe("DRAFT");

    expect((await notice("checkout.session.completed", orderId)).status).toBe(200);

    const order = await orderRow(orderId);
    expect(order.status).toBe("CONFIRMED");
    expect(order.payments[0]?.status).toBe("CAPTURED");
  });

  // The README tells a church to resend the event for orders an earlier version left like this.
  it("confirms a paid order stuck in DRAFT when the event is sent again", async () => {
    const { orderId } = await placed();
    await raw.payment.updateMany({ where: { orderId }, data: { status: "CAPTURED" } });
    const stuck = await raw.$queryRaw<{ number: number }[]>`
      SELECT o."churchId", o.number, o."createdAt", p.amount
      FROM orders o JOIN payments p ON p."orderId" = o.id
      WHERE o.status = 'DRAFT' AND p.status = 'CAPTURED' AND o.id = ${orderId}`;
    expect(stuck).toHaveLength(1);

    expect((await notice("checkout.session.completed", orderId)).status).toBe(200);

    expect((await orderRow(orderId)).status).toBe("CONFIRMED");
  });

  it("cancels a DRAFT order when its payment page expires", async () => {
    const { orderId } = await placed();

    expect((await notice("checkout.session.expired", orderId)).status).toBe(200);

    expect((await orderRow(orderId)).status).toBe("CANCELED");
  });

  it.each([
    ["a huge quantity", { items: [{ quantity: 1e12 }] }],
    ["a huge tip", { tip: 1e15 }],
    ["a tip that is text", { tip: "lots" }],
    ["a date that is not one", { scheduledFor: "soon" }],
    ["a date far in the future", { scheduledFor: "+200000-01-01T00:00:00Z" }],
    ["a customer name that is not text", { customerName: { first: "a" } }],
    ["notes that are not text", { notes: 5 }],
    ["a phone that is not text", { phone: 5550000 }],
    ["an email that is not text", { email: ["a@example.org"] }],
    ["an item name that is not text", { items: [{ itemName: { x: 1 } }] }],
    ["an address without a street", { fulfillment: "DELIVERY", deliveryAddress: { city: "T" } }],
  ] as [string, Record<string, unknown>][])("answers 400 to %s", async (_what, over) => {
    const items = (over.items as Record<string, unknown>[] | undefined)?.map((item) => line(item));
    const body = cart({ ...over, ...(items && { items }) });
    const before = await raw.order.count({ where: { churchId: church.churchId } });

    const card = await checkout(body);
    const cash = await guestOrder(post("/api/storefront/orders", body));

    expect([card.status, cash.status]).toEqual([400, 400]);
    expect((await card.json()).error).toContain("Check");
    expect(await raw.order.count({ where: { churchId: church.churchId } })).toBe(before);
  });

  it("answers 400 to a staff order with a huge quantity", async () => {
    mocks.session = { user: { id: "u", memberships: [] } };

    const res = await staffOrder(
      post("/api/orders", {
        catalogId: church.catalogId,
        channel: "PHONE",
        fulfillment: "PICKUP",
        customerName: "Caller",
        paymentMethod: "CASH",
        items: [{ itemId: church.itemId, itemName: "Plate", quantity: 1e12, unitPrice: 1 }],
      }),
    );

    expect(res.status).toBe(400);
    mocks.session = null;
  });
});
