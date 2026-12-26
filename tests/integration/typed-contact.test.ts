import DeliveriesPage from "@/app/(dashboard)/deliveries/page";
import DriversPage from "@/app/(dashboard)/drivers/page";
import PrintReceiptPage from "@/app/(dashboard)/orders/[orderId]/print/page";
import OrdersListPage from "@/app/(dashboard)/orders/page";
import DriverOrderPage from "@/app/(driver)/d/[orderId]/page";
import DriverPage from "@/app/(driver)/d/page";
import KitchenPrintPage from "@/app/(kitchen)/kitchen/print/page";
import { GET as exportOrders } from "@/app/api/orders/export/route";
import { POST as staffOrder } from "@/app/api/orders/route";
import { GET as kitchenStream } from "@/app/api/sse/kitchen/[slug]/route";
import { POST as cancelOrder } from "@/app/api/storefront/orders/[orderId]/cancel/route";
import { POST as guestOrder } from "@/app/api/storefront/orders/route";
import { matchesSearch } from "@/components/orders/orders-page";
import { sendOrderNotification, sendStaffNewOrderEmail } from "@/lib/notifications/email";
import { handleSmsEffect } from "@/lib/notifications/sms";
import { hashed } from "@/lib/rate-limit";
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
  return { session: null as unknown, send: vi.fn(), sms: vi.fn() };
});
vi.mock("@/lib/auth", () => ({ auth: async () => mocks.session }));
vi.mock("next/navigation", async (original) => ({
  ...(await original<typeof import("next/navigation")>()),
  useRouter: () => ({}),
}));
// No test here reaches Resend or Twilio.
vi.mock("resend", () => ({ Resend: vi.fn(() => ({ emails: { send: mocks.send } })) }));
vi.mock("@/lib/sms", async (original) => ({
  ...(await original<typeof import("@/lib/sms")>()),
  sendSms: mocks.sms,
}));

const run = Date.now();
let count = 0;
const address = () => `typed-${run}-${++count}@example.org`;
const number = () => `556${String(run).slice(-6)}${++count}`;
/** Effects run after the answer; long enough for one that should not have. */
const settle = () => new Promise((done) => setTimeout(done, 700));
const mailTo = (to: string) => mocks.send.mock.calls.filter(([mail]) => mail.to === to);
// Elements hold their icons' modules, which refer to themselves.
const text = (page: unknown) => {
  const seen = new WeakSet<object>();
  return JSON.stringify(page, (_key, value) => {
    if (typeof value !== "object" || value === null) return value;
    if (seen.has(value)) return undefined;
    seen.add(value);
    return value;
  });
};

describe.skipIf(!process.env.DATABASE_URL)("whose name an order goes by", () => {
  let church: Church;
  let ownerId: string;

  beforeAll(async () => {
    process.env.NEXTAUTH_SECRET = "test-secret";
    church = await makeChurch();
    const { churchId } = church;
    await raw.church.update({
      where: { id: churchId },
      data: {
        settings: {
          update: { brandTokens: { emailStaffOnNewOrder: true, deliveryEnabled: true } },
        },
      },
    });
    ownerId = (await makeUser("owner")).id;
    await raw.membership.create({
      data: { userId: ownerId, churchId, roles: ["OWNER", "DRIVER"] },
    });
    await raw.kitchen.create({ data: { churchId, name: "Main", slug: "main", isDefault: true } });
  });
  beforeEach(() => {
    mocks.session = null;
    mocks.send.mockReset().mockResolvedValue({ data: { id: "email" } });
    mocks.sms.mockReset().mockResolvedValue({ success: true });
  });
  afterAll(async () => {
    await raw.verificationToken.deleteMany({
      where: { identifier: `limit:church:${church.churchId}` },
    });
    await raw.emailLog.deleteMany({ where: { churchId: church.churchId } });
    await cleanUp();
  });

  async function known() {
    const phone = number();
    const email = address();
    const { id } = await raw.customer.create({
      data: {
        churchId: church.churchId,
        name: "Pat Stored",
        phone,
        phoneNormalized: phone,
        email,
        emailNormalized: email,
        smsOptIn: true,
      },
    });
    return { id, phone, email };
  }

  async function guest(over: Record<string, unknown>) {
    const res = await guestOrder(
      post("/api/storefront/orders", {
        churchSlug: church.slug,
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
        paymentMethod: "cash",
        ...over,
      }),
    );
    expect(res.status).toBe(201);
    const { orderId } = (await res.json()) as { orderId: string };
    await settle();
    return { orderId, res };
  }

  async function staff(over: Record<string, unknown>) {
    mocks.session = await sessionFor(ownerId);
    const res = await staffOrder(
      post("/api/orders", {
        catalogId: church.catalogId,
        channel: "PHONE",
        fulfillment: "PICKUP",
        paymentMethod: "CASH",
        items: [{ itemId: church.itemId, itemName: "Plate", quantity: 1, unitPrice: 1000 }],
        ...over,
      }),
    );
    expect(res.status).toBe(201);
    return ((await res.json()) as { orderId: string }).orderId;
  }

  const ready = (orderId: string) => ({
    kind: "sms.order_ready" as const,
    orderId,
    idempotencyKey: `ready-${orderId}`,
  });

  /** Every message an order can send its guest. */
  async function message(orderId: string) {
    await sendOrderNotification(orderId, "READY");
    await handleSmsEffect(ready(orderId));
  }

  it("tells two people who share an email apart on every staff screen", async () => {
    const before = await known();
    const sam = await guest({ customerName: "Sam Typed", email: before.email });
    const lee = await guest({ customerName: "Lee Typed", email: before.email });
    const ids = [sam.orderId, lee.orderId];
    await raw.order.updateMany({ where: { id: { in: ids } }, data: { status: "CONFIRMED" } });
    mocks.session = await sessionFor(ownerId);

    const stop = new AbortController();
    const stream = await kitchenStream(
      new NextRequest("http://localhost/api/sse/kitchen/main", { signal: stop.signal }),
      params({ slug: "main" }),
    );
    const first = new TextDecoder().decode((await stream.body?.getReader().read())?.value);
    stop.abort();
    const kitchenPrint = renderToStaticMarkup(await KitchenPrintPage());
    const csv = await (
      await exportOrders(new NextRequest("http://localhost/api/orders/export?range=all"))
    ).text();
    for (const screen of [first, kitchenPrint, csv]) {
      expect(screen).toContain("Sam Typed");
      expect(screen).toContain("Lee Typed");
      expect(screen).not.toContain("Pat Stored");
    }
    // Nothing typed for the phone, so nobody else's is handed to staff.
    expect(csv).not.toContain(before.phone);

    const receipt = renderToStaticMarkup(await PrintReceiptPage(params({ orderId: sam.orderId })));
    expect(receipt).toContain("Sam Typed");
    expect(receipt).toContain(before.email);
    expect(receipt).not.toContain("Pat Stored");
    expect(receipt).not.toContain(before.phone);

    const page = await OrdersListPage({ searchParams: Promise.resolve({ range: "all" }) });
    const rows = page.props.children[1].props.orders.filter((o: { id: string }) =>
      ids.includes(o.id),
    );
    expect(rows.map((o: { customer: { name: string } }) => o.customer.name).sort()).toEqual([
      "Lee Typed",
      "Sam Typed",
    ]);
    const found = (term: string) =>
      rows.filter((o: Parameters<typeof matchesSearch>[0]) => matchesSearch(o, term)).length;
    expect(found("sam typed")).toBe(1);
    expect(found("pat stored")).toBe(2);
    expect(found("nobody")).toBe(0);

    mocks.send.mockClear();
    await sendStaffNewOrderEmail(sam.orderId);
    expect(mocks.send.mock.calls[0]?.[0].html).toContain("Sam Typed");
    expect(mocks.send.mock.calls[0]?.[0].html).not.toContain("Pat Stored");
    expect(mocks.send.mock.calls[0]?.[0].html).not.toContain(before.phone);
  });

  it("goes by the stored customer for an older order with nothing typed", async () => {
    const before = await known();
    const { churchId, catalogId } = church;
    const order = await raw.order.create({
      data: {
        churchId,
        catalogId,
        customerId: before.id,
        number: 9000,
        channel: "ONLINE",
        fulfillment: "PICKUP",
        status: "READY",
        currency: "USD",
        receiptLanguageVersion: 1,
        subtotal: 1000,
        total: 1000,
      },
    });

    await message(order.id);

    expect(mailTo(before.email)[0]?.[0].html).toContain("Pat Stored");
    expect(mocks.sms.mock.calls[0]?.[0]).toBe(before.phone);
    mocks.session = await sessionFor(ownerId);
    const receipt = renderToStaticMarkup(await PrintReceiptPage(params({ orderId: order.id })));
    expect(receipt).toContain("Pat Stored");
    expect(receipt).toContain(before.phone);
  });

  it("sends nothing to the stored email or number a guest left empty", async () => {
    const before = await known();
    const byPhone = await guest({ customerName: "Sam Typed", phone: before.phone });
    const byEmail = await guest({ customerName: "Lee Typed", email: before.email });
    mocks.send.mockClear();
    mocks.sms.mockClear();

    await message(byPhone.orderId);
    expect(mailTo(before.email)).toEqual([]);
    mocks.sms.mockClear();
    await message(byEmail.orderId);
    expect(mocks.sms).not.toHaveBeenCalled();

    mocks.send.mockClear();
    const identifier = `limit:to:${hashed(before.email)}`;
    const counted = () => raw.verificationToken.count({ where: { identifier } });
    const limited = await counted();
    const cancel = post(`/api/storefront/orders/${byPhone.orderId}/cancel`);
    for (const c of byPhone.res.cookies.getAll()) cancel.cookies.set(c.name, c.value);
    expect((await cancelOrder(cancel, params({ orderId: byPhone.orderId }))).status).toBe(200);
    await settle();
    expect(mailTo(before.email)).toEqual([]);
    // Not an exact count: another test file clears these rows while this one runs.
    expect(await counted()).toBeLessThanOrEqual(limited);
  });

  it("does not show whoever delivers a number stored for somebody else", async () => {
    const before = await known();
    const { orderId } = await guest({
      customerName: "Sam Typed",
      email: before.email,
      fulfillment: "DELIVERY",
      deliveryAddress: {
        line1: "1 St",
        city: "T",
        region: "R",
        postalCode: "00000",
        country: "US",
      },
      expectedTotal: 1300,
    });
    await raw.deliveryInfo.update({ where: { orderId }, data: { driverId: ownerId } });
    await raw.order.update({ where: { id: orderId }, data: { status: "READY" } });
    mocks.session = await sessionFor(ownerId);

    for (const page of [
      await DriverPage(),
      await DriverOrderPage(params({ orderId })),
      await DeliveriesPage(),
      await DriversPage(),
    ]) {
      expect(text(page)).toContain("Sam Typed");
      expect(text(page)).not.toContain("Pat Stored");
      expect(text(page)).not.toContain(before.phone);
    }
  });

  it("still writes to a known customer staff filled in from the phone lookup", async () => {
    const before = await known();
    const orderId = await staff({
      customerName: "Pat Stored",
      customerPhone: before.phone,
      customerEmail: before.email,
    });

    await message(orderId);

    expect(mailTo(before.email)).toHaveLength(1);
    expect(mocks.sms.mock.calls[0]?.[0]).toBe(before.phone);
  });

  it("writes only to what staff typed when they left the rest empty", async () => {
    const before = await known();
    const orderId = await staff({ customerName: "Sam Typed", customerPhone: before.phone });

    await message(orderId);

    expect(mailTo(before.email)).toEqual([]);
    expect(mocks.sms).toHaveBeenCalledOnce();
  });

  it("texts no number without a digit, consent or not", async () => {
    const { orderId } = await guest({
      customerName: "Sam Typed",
      phone: "call me",
      smsOptIn: true,
    });

    await handleSmsEffect(ready(orderId));

    expect(mocks.sms).not.toHaveBeenCalled();
  });
});
