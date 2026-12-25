import DeliveriesPage from "@/app/(dashboard)/deliveries/page";
import DriverOrderPage from "@/app/(driver)/d/[orderId]/page";
import DriverPage from "@/app/(driver)/d/page";
import { POST as staffOrder } from "@/app/api/orders/route";
import { POST as guestOrder } from "@/app/api/storefront/orders/route";
import { POST as stripeCheckout } from "@/app/api/storefront/stripe/checkout/route";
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

const mocks = vi.hoisted(() => ({ session: null as unknown, checkout: vi.fn(), sms: vi.fn() }));
vi.mock("@/lib/auth", () => ({ auth: async () => mocks.session }));
// No test here reaches Stripe, Resend or Twilio.
vi.mock("@/lib/notifications/email", () => ({
  sendOrderNotification: vi.fn(),
  sendStaffNewOrderEmail: vi.fn(),
}));
vi.mock("@/lib/sms", async (original) => ({
  ...(await original<typeof import("@/lib/sms")>()),
  sendSms: mocks.sms,
}));
vi.mock("@/lib/stripe/client", () => ({
  getStripeForChurch: async () => ({ checkout: { sessions: { create: mocks.checkout } } }),
  getStripeWebhookSecret: async () => "whsec_test",
}));

const run = Date.now();
let count = 0;
const address = () => `guest-${run}-${++count}@example.org`;
const number = () => `555${String(run).slice(-6)}${++count}`;
/** Effects run after the answer; long enough for one that should not have. */
const settle = () => new Promise((done) => setTimeout(done, 700));
const textsTo = (to: string) => mocks.sms.mock.calls.filter(([phone]) => phone === to);

describe.skipIf(!process.env.DATABASE_URL)("guests the church may already know", () => {
  let church: Church;

  beforeAll(async () => {
    process.env.NEXTAUTH_SECRET = "test-secret";
    church = await makeChurch();
  });
  beforeEach(() => {
    mocks.session = null;
    mocks.sms.mockReset().mockResolvedValue({ success: true });
    mocks.checkout.mockReset().mockResolvedValue({ id: "cs", url: "https://pay.test/s" });
  });
  afterAll(async () => {
    // Only this church's: other files are counting theirs.
    await raw.verificationToken.deleteMany({
      where: { identifier: `limit:church:${church.churchId}` },
    });
    await cleanUp();
  });

  async function known(smsOptIn = false) {
    const phone = number();
    const email = address();
    const data = { name: "Pat Known", phone, phoneNormalized: phone, smsOptIn };
    const { id } = await raw.customer.create({
      data: { ...data, churchId: church.churchId, email, emailNormalized: email },
    });
    return { id, phone, email };
  }
  const stored = (id: string) => raw.customer.findUniqueOrThrow({ where: { id } });
  const orderOf = (orderId: string) =>
    raw.order.findUniqueOrThrow({ where: { id: orderId }, include: { payments: true } });

  const cart = (over: Record<string, unknown>) => ({
    churchSlug: church.slug,
    customerName: "Sam Typed",
    paymentMethod: "cash",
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
  async function atCounter(over: Record<string, unknown>) {
    const res = await guestOrder(post("/api/storefront/orders", cart(over)));
    expect(res.status).toBe(201);
    const { orderId } = (await res.json()) as { orderId: string };
    return orderOf(orderId);
  }
  const byCard = (over: Record<string, unknown>) =>
    stripeCheckout(post("/api/storefront/stripe/checkout", cart(over)));

  it.each([
    ["at the counter", async (over: Record<string, unknown>) => (await atCounter(over)).customerId],
    [
      "by card",
      async (over: Record<string, unknown>) => {
        expect((await byCard(over)).status).toBe(200);
        const { orderId } = mocks.checkout.mock.calls.at(-1)?.[0].metadata ?? {};
        return (await orderOf(orderId)).customerId;
      },
    ],
  ])("takes a known email with a new phone %s, changing nothing stored", async (_how, take) => {
    const before = await known();
    const was = await stored(before.id);

    expect(await take({ email: before.email, phone: number(), smsOptIn: true })).toBe(before.id);

    expect(await stored(before.id)).toEqual(was);
  });

  it("takes a known phone with a new email from staff", async () => {
    const before = await known();
    const was = await stored(before.id);
    const user = await makeUser("staff");
    const { churchId, catalogId, itemId } = church;
    await raw.membership.create({ data: { userId: user.id, churchId, roles: ["STAFF"] } });
    mocks.session = await sessionFor(user.id);
    const typed = address();

    const res = await staffOrder(
      post("/api/orders", {
        catalogId,
        channel: "PHONE",
        fulfillment: "PICKUP",
        customerName: "Sam Typed",
        customerPhone: before.phone,
        customerEmail: typed,
        paymentMethod: "CASH",
        items: [{ itemId, itemName: "Plate", quantity: 1, unitPrice: 1000 }],
      }),
    );

    expect(res.status).toBe(201);
    const order = await orderOf((await res.json()).orderId);
    expect(order.customerId).toBe(before.id);
    expect(order.payments[0]?.metadata).toMatchObject({ contactEmail: typed });
    expect(await stored(before.id)).toEqual(was);
  });

  it("takes every one of several new guests with one email at the same moment", async () => {
    const email = address();

    const answers = await Promise.all(
      Array.from({ length: 5 }, () => byCard({ email, phone: number() })),
    );

    expect(answers.map((res) => res.status)).toEqual([200, 200, 200, 200, 200]);
    const where = { churchId: church.churchId, emailNormalized: email };
    expect(await raw.customer.count({ where })).toBe(1);
  });

  it("texts the number typed, never the one stored for the email", async () => {
    const before = await known(true);
    const typed = number();

    await atCounter({ email: before.email, phone: typed, smsOptIn: true });

    await vi.waitFor(() => expect(textsTo(typed)).toHaveLength(1));
    expect(textsTo(before.phone)).toEqual([]);
  });

  it("does not carry the stored consent to another number", async () => {
    await atCounter({ email: (await known(true)).email, phone: number() });
    // Opting in without typing a number turns on nothing for the stored one.
    await atCounter({ email: (await known()).email, smsOptIn: true });

    await settle();
    expect(mocks.sms).not.toHaveBeenCalled();
  });

  it("shows whoever delivers the number typed for it", async () => {
    const before = await known();
    const typed = number();
    const { churchId } = church;
    const to = { line1: "1 St", city: "T", region: "R", postalCode: "00000", country: "US" };
    const order = await atCounter({
      email: before.email,
      phone: typed,
      fulfillment: "DELIVERY",
      deliveryAddress: to,
      expectedTotal: 1300,
    });
    const driver = await makeUser("driver");
    await raw.membership.create({ data: { userId: driver.id, churchId, roles: ["DRIVER"] } });
    await raw.deliveryInfo.update({ where: { orderId: order.id }, data: { driverId: driver.id } });
    await raw.order.update({ where: { id: order.id }, data: { status: "READY" } });
    mocks.session = await sessionFor(driver.id);
    // Elements hold their icons' modules, which refer to themselves.
    const text = (page: unknown) => {
      const seen = new WeakSet();
      return JSON.stringify(page, (_key, value) => {
        if (typeof value !== "object" || !value) return value;
        if (seen.has(value)) return undefined;
        seen.add(value);
        return value;
      });
    };
    const driven = [await DriverOrderPage(params({ orderId: order.id })), await DriverPage()];
    const owner = await makeUser("owner");
    await raw.membership.create({ data: { userId: owner.id, churchId, roles: ["OWNER"] } });
    mocks.session = await sessionFor(owner.id);
    // The staff board lists what is assigned to whoever is looking.
    await raw.deliveryInfo.update({ where: { orderId: order.id }, data: { driverId: owner.id } });

    const pages = [...driven, await DeliveriesPage()].map(text);

    for (const page of pages) {
      expect(page).toContain(typed);
      expect(page).not.toContain(before.phone);
    }
  });
});
