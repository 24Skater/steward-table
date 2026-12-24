import { PATCH as staffStatus } from "@/app/api/orders/[orderId]/status/route";
import { POST as bulkStatus } from "@/app/api/orders/bulk-status/route";
import { POST as guestCancel } from "@/app/api/storefront/orders/[orderId]/cancel/route";
import { POST as stripeCheckout } from "@/app/api/storefront/stripe/checkout/route";
import { POST as stripeWebhook } from "@/app/api/webhooks/stripe/route";
import type { OrderStatus } from "@prisma/client";
import { NextRequest } from "next/server";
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

const mocks = vi.hoisted(() => ({
  session: null as unknown,
  // Runs after a route has looked at the order and before it moves it.
  meanwhile: null as null | (() => Promise<unknown>),
  expire: vi.fn(),
  refund: vi.fn(),
}));
vi.mock("@/lib/auth", () => ({ auth: async () => mocks.session }));
vi.mock("@/lib/notifications/email", () => ({
  sendOrderNotification: vi.fn(),
  sendStaffNewOrderEmail: vi.fn(),
}));
vi.mock("@/lib/orders/transitions", async (original) => {
  const real = await original<typeof import("@/lib/orders/transitions")>();
  return {
    ...real,
    transition: async (...args: Parameters<typeof real.transition>) => {
      const first = mocks.meanwhile;
      mocks.meanwhile = null;
      await first?.();
      return real.transition(...args);
    },
  };
});
// No test here reaches Stripe.
vi.mock("@/lib/stripe/client", () => ({
  getStripeForChurch: async () => ({
    checkout: {
      sessions: {
        create: async () => ({ id: "cs_guard", url: "https://pay.test/s" }),
        expire: mocks.expire,
      },
    },
    refunds: { create: mocks.refund },
    webhooks: { constructEvent: (body: string) => JSON.parse(body) },
  }),
  getStripeWebhookSecret: async () => "whsec_test",
}));

describe.skipIf(!process.env.DATABASE_URL)("who may cancel, and what it sets off", () => {
  let church: Church;
  let staff: unknown;

  beforeAll(async () => {
    process.env.NEXTAUTH_SECRET = "test-secret";
    church = await makeChurch();
    const user = await makeUser("staff");
    await raw.membership.create({
      data: { userId: user.id, churchId: church.churchId, roles: ["STAFF"] },
    });
    staff = await sessionFor(user.id);
  });
  afterAll(async () => {
    await raw.refund.deleteMany({ where: { order: { churchId: church.churchId } } });
    await cleanUp();
  });
  beforeEach(() => {
    mocks.session = null;
    mocks.meanwhile = null;
    mocks.expire.mockReset().mockResolvedValue({});
    mocks.refund.mockReset().mockResolvedValue({ id: "re_guard", amount: 1000 });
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
    const cookie = res.cookies.getAll()[0];
    const orderId = cookie?.name.replace("order_pass_", "") as string;
    return { orderId, cookie: `${cookie?.name}=${cookie?.value}` };
  }

  const move = (id: string, status: OrderStatus) =>
    raw.order.update({ where: { id }, data: { status } });
  const row = (id: string) =>
    raw.order.findUniqueOrThrow({ where: { id }, include: { payments: true } });

  const cancelAsGuest = ({ orderId, cookie }: { orderId: string; cookie: string }) =>
    guestCancel(post("/x", undefined, { cookie }), params({ orderId }));

  function cancelAsStaff(orderId: string) {
    mocks.session = staff;
    const req = new NextRequest("http://localhost:3000/x", {
      method: "PATCH",
      body: JSON.stringify({ status: "CANCELED" }),
    });
    return staffStatus(req, params({ orderId }));
  }

  function notice(type: string, orderId: string, over: Record<string, unknown> = {}) {
    const metadata = { orderId, churchId: church.churchId };
    const object = {
      metadata,
      amount_total: 1000,
      currency: "usd",
      payment_intent: "pi_g",
      ...over,
    };
    const event = { id: `evt_${type}_${orderId}`, type, data: { object } };
    return stripeWebhook(post("/api/webhooks/stripe", event, { "stripe-signature": "sig" }));
  }

  it("refunds a draft that was already paid when staff cancel it", async () => {
    const { orderId } = await placed();
    await raw.payment.updateMany({
      where: { orderId },
      data: { status: "CAPTURED", externalId: "pi_draft" },
    });

    expect((await cancelAsStaff(orderId)).status).toBe(200);

    await vi.waitFor(async () => expect((await row(orderId)).payments[0]?.status).toBe("REFUNDED"));
  });

  it("does not let a guest cancel an order that has just been confirmed", async () => {
    const order = await placed();
    await move(order.orderId, "SUBMITTED");
    mocks.meanwhile = () => move(order.orderId, "CONFIRMED");

    expect((await cancelAsGuest(order)).status).toBe(409);
    expect((await row(order.orderId)).status).toBe("CONFIRMED");
  });

  it("does not let staff cancel an order that moved on after it was checked", async () => {
    const { orderId } = await placed();
    await move(orderId, "CONFIRMED");
    mocks.meanwhile = () => move(orderId, "IN_KITCHEN");

    expect((await cancelAsStaff(orderId)).status).toBe(422);
    expect((await row(orderId)).status).toBe("IN_KITCHEN");
  });

  it("does not cancel an order paid for while its payment page was expiring", async () => {
    const { orderId } = await placed();
    mocks.meanwhile = () => move(orderId, "CONFIRMED");

    expect((await notice("checkout.session.expired", orderId)).status).toBe(200);
    expect((await row(orderId)).status).toBe("CONFIRMED");
  });

  it("waits only a few seconds for Stripe to close the payment page", async () => {
    await cancelAsGuest(await placed());

    expect(mocks.expire).toHaveBeenCalledWith(
      "cs_guard",
      {},
      { timeout: 5000, maxNetworkRetries: 0 },
    );
  });

  it.each([
    ["on the order", cancelAsStaff],
    [
      "in bulk",
      (orderId: string) => {
        mocks.session = staff;
        return bulkStatus(post("/x", { orderIds: [orderId], targetStatus: "CANCELED" }));
      },
    ],
  ])("closes the payment page when staff cancel %s", async (_where, cancel) => {
    const { orderId } = await placed();

    expect((await cancel(orderId)).status).toBe(200);

    expect(mocks.expire.mock.calls[0]?.[0]).toBe("cs_guard");
  });

  it("does nothing for a payment page that completed without the money", async () => {
    const { orderId } = await placed();

    await notice("checkout.session.completed", orderId, { payment_status: "unpaid" });

    const order = await row(orderId);
    expect(order.status).toBe("DRAFT");
    expect(order.payments[0]?.status).toBe("PENDING");
  });
});
