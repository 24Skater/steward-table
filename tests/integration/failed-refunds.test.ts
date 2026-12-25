import { POST as refundRoute } from "@/app/api/orders/[orderId]/refund/route";
import { POST as webhook } from "@/app/api/webhooks/stripe/route";
import { sendOrderNotification } from "@/lib/notifications/email";
import { refundCapturedPayment } from "@/lib/payments/stripe-refund";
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
  create: vi.fn(),
  list: vi.fn(),
  event: vi.fn(),
}));
vi.mock("@/lib/auth", () => ({ auth: async () => mocks.session }));
// No test here reaches Stripe or sends mail.
vi.mock("@/lib/notifications/email", () => ({ sendOrderNotification: vi.fn() }));
vi.mock("@/lib/stripe/client", () => ({
  getStripeForChurch: async () => ({
    refunds: { create: mocks.create, list: mocks.list },
    webhooks: { constructEvent: mocks.event },
  }),
  getStripeWebhookSecret: async () => "whsec_test",
}));

const run = Date.now();
let count = 0;

describe.skipIf(!process.env.DATABASE_URL)("a refund that Stripe later fails", () => {
  let church: Church;
  let ownerId: string;
  let customerId: string;

  beforeAll(async () => {
    church = await makeChurch();
    const { churchId } = church;
    ownerId = (await makeUser("owner")).id;
    await raw.membership.create({ data: { userId: ownerId, churchId, roles: ["OWNER"] } });
    customerId = (await raw.customer.create({ data: { churchId, name: "Guest" } })).id;
  });
  beforeEach(async () => {
    mocks.session = await sessionFor(ownerId);
    mocks.create.mockReset();
    mocks.list.mockReset().mockResolvedValue({ data: [] });
  });
  afterAll(cleanUp);

  /** A card order of 10.00, with what has been written down about refunding it. */
  async function paid(
    status: OrderStatus,
    paymentStatus: "PENDING" | "CAPTURED" | "PARTIALLY_REFUNDED" | "REFUNDED",
    refunds: { amount: number; externalId: string | null }[] = [],
  ) {
    const n = ++count;
    const intent = `pi_${run}_${n}`;
    const order = await raw.order.create({
      data: {
        churchId: church.churchId,
        customerId,
        number: n,
        status,
        catalogId: church.catalogId,
        channel: "ONLINE",
        currency: "USD",
        receiptLanguageVersion: 1,
        fulfillment: "PICKUP",
        subtotal: 1000,
        total: 1000,
        events: { create: { toStatus: status, createdAt: new Date(Date.now() - 600_000) } },
      },
    });
    const payment = await raw.payment.create({
      data: {
        orderId: order.id,
        method: "STRIPE_CARD",
        status: paymentStatus,
        amount: 1000,
        currency: "USD",
        externalId: intent,
      },
    });
    for (const r of refunds) {
      await raw.refund.create({
        data: {
          ...r,
          orderId: order.id,
          paymentId: payment.id,
          reason: "test",
          status: "COMPLETED",
        },
      });
    }
    return { orderId: order.id, intent };
  }

  async function failed(
    intent: string,
    id: string,
    over: {
      type?: string;
      status?: string;
      amount?: number;
      metadata?: Record<string, string>;
    } = {},
  ) {
    const object = {
      id,
      payment_intent: intent,
      amount: over.amount ?? 1000,
      status: over.status ?? "failed",
      metadata: over.metadata ?? {},
    };
    const event = { id: `evt_${++count}`, type: over.type ?? "refund.failed", data: { object } };
    mocks.event.mockReturnValue(event);
    const res = await webhook(
      new NextRequest("http://localhost/api/webhooks/stripe", {
        method: "POST",
        headers: { "stripe-signature": "t" },
        body: JSON.stringify(event),
      }),
    );
    expect(res.status).toBe(200);
  }

  async function state(orderId: string) {
    const order = await raw.order.findUniqueOrThrow({
      where: { id: orderId },
      include: { payments: true, refunds: { orderBy: { createdAt: "asc" } } },
    });
    const notices = await raw.notification.findMany({
      where: { churchId: church.churchId, link: `/orders/${orderId}` },
    });
    return {
      status: order.status,
      payment: order.payments[0]?.status,
      refunds: order.refunds.map((r) => r.status),
      notices: notices.length,
    };
  }

  /** What has been written while somebody else holds the order's lock. */
  async function whileLocked(orderId: string, work: () => Promise<unknown>) {
    let running: Promise<unknown> = Promise.resolve();
    const seen = await raw.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM orders WHERE id = ${orderId} FOR NO KEY UPDATE`;
      running = work();
      await new Promise((done) => setTimeout(done, 700));
      return state(orderId);
    });
    await running;
    return seen;
  }

  const retry = (orderId: string, expectedRefundedCents = 0) =>
    refundRoute(
      post(`/api/orders/${orderId}/refund`, { refundAll: true, expectedRefundedCents }),
      params({ orderId }),
    );

  it.each(["charge.refund.updated", "refund.failed"])(
    "stops being shown as done on %s, once, and can be sent again",
    async (type) => {
      const { orderId, intent } = await paid("REFUNDED", "REFUNDED", [
        { amount: 1000, externalId: `re_${run}_${type}` },
      ]);

      await failed(intent, `re_${run}_${type}`, { type });
      await failed(intent, `re_${run}_${type}`, { type: "refund.failed" });
      expect(await state(orderId)).toEqual({
        status: "REFUNDED",
        payment: "PARTIALLY_REFUNDED",
        refunds: ["FAILED"],
        notices: 1,
      });

      mocks.create.mockResolvedValue({ id: `re_again_${type}${run}`, status: "succeeded" });
      expect((await retry(orderId)).status).toBe(200);
      expect(await state(orderId)).toMatchObject({
        payment: "REFUNDED",
        refunds: ["FAILED", "COMPLETED"],
      });
    },
  );

  it("can be sent again on a canceled order, and nothing sends it by itself", async () => {
    const { orderId, intent } = await paid("CANCELED", "REFUNDED", [
      { amount: 1000, externalId: `re_${run}_canceled` },
    ]);
    await failed(intent, `re_${run}_canceled`);

    // The sweep only takes captured payments. It is not run here: it serves every
    // church, and would take the orders other test files are counting.
    expect(await state(orderId)).toMatchObject({ payment: "PARTIALLY_REFUNDED" });

    mocks.create.mockResolvedValue({ id: `re_again_canceled${run}`, status: "succeeded" });
    expect((await retry(orderId)).status).toBe(200);
    expect(await state(orderId)).toMatchObject({ status: "CANCELED", payment: "REFUNDED" });
  });

  it("is written down when it fails before the automatic refund recorded it", async () => {
    const { orderId, intent } = await paid("CANCELED", "CAPTURED");
    const id = `re_${run}_early`;
    await failed(intent, id);
    expect(await state(orderId)).toMatchObject({ refunds: ["FAILED"], notices: 1 });

    // The sweep sends the same key, and Stripe repeats its first answer.
    mocks.create.mockResolvedValue({ id, status: "pending", amount: 1000 });
    await refundCapturedPayment(orderId);
    expect(await state(orderId)).toMatchObject({
      payment: "PARTIALLY_REFUNDED",
      refunds: ["FAILED"],
      notices: 1,
    });
  });

  const amounts = async (orderId: string) =>
    (await raw.refund.findMany({ where: { orderId }, orderBy: { createdAt: "asc" } })).map((r) => [
      r.status,
      r.amount,
    ]);

  it("still refunds a canceled order when a dashboard refund of it failed", async () => {
    const { orderId, intent } = await paid("CANCELED", "CAPTURED");
    await failed(intent, `re_${run}_piece`, { amount: 200 });
    expect(await state(orderId)).toMatchObject({ payment: "CAPTURED", notices: 1 });

    mocks.create.mockResolvedValue({ id: `re_${run}_all`, status: "succeeded", amount: 1000 });
    await refundCapturedPayment(orderId);
    expect(await state(orderId)).toMatchObject({ payment: "REFUNDED" });
    expect(await amounts(orderId)).toEqual([
      ["FAILED", 200],
      ["COMPLETED", 1000],
    ]);
  });

  it("records the automatic refund when an earlier one fails while it is being sent", async () => {
    const earlier = `re_${run}_earlier`;
    const { orderId, intent } = await paid("CANCELED", "CAPTURED", [
      { amount: 200, externalId: earlier },
    ]);
    mocks.create.mockImplementation(async () => {
      await failed(intent, earlier, { amount: 200 });
      return { id: `re_${run}_rest`, status: "succeeded", amount: 800 };
    });
    vi.mocked(sendOrderNotification).mockClear();

    await refundCapturedPayment(orderId);

    expect(await state(orderId)).toMatchObject({ payment: "PARTIALLY_REFUNDED" });
    expect(await amounts(orderId)).toEqual([
      ["FAILED", 200],
      ["COMPLETED", 800],
    ]);
    expect(sendOrderNotification).toHaveBeenCalledWith(orderId, "PAYMENT_REFUNDED");
  });

  it("leaves a piece to be sent again when it fails while the rest is being refunded", async () => {
    // 2.00 was refunded in Stripe's dashboard and never written down here.
    const { orderId, intent } = await paid("CANCELED", "CAPTURED");
    mocks.create.mockImplementation(async () => {
      await failed(intent, `re_${run}_lost`, { amount: 200 });
      return { id: `re_${run}_eight`, status: "succeeded", amount: 800 };
    });

    await refundCapturedPayment(orderId);

    expect(await state(orderId)).toMatchObject({ payment: "PARTIALLY_REFUNDED" });
    expect(await amounts(orderId)).toEqual([
      ["FAILED", 200],
      ["COMPLETED", 800],
    ]);
  });

  it("writes the automatic refund down once when two copies of it run together", async () => {
    const { orderId } = await paid("COMPLETED", "CAPTURED");
    mocks.create.mockResolvedValue({ id: `re_${run}_twice`, status: "succeeded", amount: 1000 });
    await Promise.all([refundCapturedPayment(orderId), refundCapturedPayment(orderId)]);
    expect((await state(orderId)).refunds).toEqual(["COMPLETED"]);
  });

  // Each thing a row must be for a failure without our id or Stripe's to be taken as its.
  it.each([
    ["is of another amount", { amount: 300 }],
    ["names another of Stripe's refunds", { externalId: `re_${run}_other` }],
    ["is not confirmed", { status: "PENDING" as const }],
    ["belongs to no card payment", { paymentId: null }],
  ])("leaves a row that %s", async (_what, row) => {
    const { orderId, intent } = await paid("COMPLETED", "REFUNDED");
    const payment = await raw.payment.findFirstOrThrow({ where: { orderId } });
    const kept = await raw.refund.create({
      data: {
        orderId,
        paymentId: payment.id,
        amount: 200,
        reason: "test",
        status: "COMPLETED",
        ...row,
      },
    });

    await failed(intent, `re_${run}_stray_${++count}`, { amount: 200 });

    const after = await raw.refund.findUniqueOrThrow({ where: { id: kept.id } });
    expect(after.status).toBe(kept.status);
    expect((await state(orderId)).refunds).toHaveLength(2);
  });

  it("is not recorded as done when the automatic refund comes back failed", async () => {
    const { orderId } = await paid("CANCELED", "CAPTURED");
    mocks.create.mockResolvedValue({ id: `re_${run}_auto`, status: "failed", amount: 1000 });
    await refundCapturedPayment(orderId);
    expect(await state(orderId)).toMatchObject({
      payment: "PARTIALLY_REFUNDED",
      refunds: ["FAILED"],
      notices: 1,
    });
  });

  it("leaves a payment that still holds everything to be refunded on cancel", async () => {
    const { orderId, intent } = await paid("COMPLETED", "CAPTURED");
    await failed(intent, `re_${run}_dashboard`);
    expect(await state(orderId)).toMatchObject({ payment: "CAPTURED", refunds: ["FAILED"] });
  });

  it("is matched to a dashboard refund recorded without Stripe's id", async () => {
    const { orderId, intent } = await paid("CANCELED", "REFUNDED", [
      { amount: 1000, externalId: null },
    ]);
    await failed(intent, `re_${run}_unnamed`);
    expect(await state(orderId)).toMatchObject({ refunds: ["FAILED"], notices: 1 });

    mocks.create.mockResolvedValue({ id: `re_again_unnamed${run}`, status: "succeeded" });
    expect((await retry(orderId)).status).toBe(200);
  });

  it("waits for the order's lock before recording an automatic refund", async () => {
    // Not CANCELED: a sweep run by another test file would take it.
    const { orderId } = await paid("COMPLETED", "CAPTURED");
    mocks.create.mockResolvedValue({ id: `re_${run}_locked`, status: "succeeded", amount: 1000 });

    const seen = await whileLocked(orderId, () => refundCapturedPayment(orderId));
    expect(seen).toMatchObject({ payment: "CAPTURED", refunds: [] });
    expect(await state(orderId)).toMatchObject({ payment: "REFUNDED", refunds: ["COMPLETED"] });
  });

  it("is left alone by an event that reports the refund succeeded", async () => {
    const id = `re_${run}_fine`;
    const { orderId, intent } = await paid("REFUNDED", "REFUNDED", [
      { amount: 1000, externalId: id },
    ]);
    await failed(intent, id, { type: "charge.refund.updated", status: "succeeded" });
    expect(await state(orderId)).toMatchObject({ refunds: ["COMPLETED"], notices: 0 });
  });

  it("counts a canceled refund as failed", async () => {
    const id = `re_${run}_called_off`;
    const { orderId, intent } = await paid("REFUNDED", "REFUNDED", [
      { amount: 1000, externalId: id },
    ]);
    await failed(intent, id, { status: "canceled" });
    expect(await state(orderId)).toMatchObject({ refunds: ["FAILED"], notices: 1 });
  });

  it("is matched by our own row id before Stripe's id was written down", async () => {
    const { orderId, intent } = await paid("CANCELED", "REFUNDED");
    const payment = await raw.payment.findFirstOrThrow({ where: { orderId } });
    const row = await raw.refund.create({
      data: { orderId, paymentId: payment.id, amount: 1000, reason: "test", status: "PENDING" },
    });
    await failed(intent, `re_${run}_ours`, { metadata: { refundId: row.id } });
    expect((await state(orderId)).refunds).toEqual(["FAILED"]);
  });

  it("waits for the order's lock before recording a failure", async () => {
    const { orderId, intent } = await paid("COMPLETED", "CAPTURED");
    const seen = await whileLocked(orderId, () => failed(intent, `re_${run}_wait`));
    expect(seen).toMatchObject({ refunds: [], notices: 0 });
    expect(await state(orderId)).toMatchObject({ refunds: ["FAILED"], notices: 1 });
  });

  it("is not offered on a canceled order whose refund has not failed", async () => {
    const { orderId } = await paid("CANCELED", "CAPTURED");
    expect((await retry(orderId)).status).toBe(422);
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it("does not let one church's signed event touch another church's order", async () => {
    const { orderId, intent } = await paid("COMPLETED", "PENDING");
    const other = await makeChurch();
    const event = {
      id: `evt_${++count}`,
      type: "checkout.session.completed",
      data: {
        object: {
          payment_status: "paid",
          payment_intent: intent,
          amount_total: 1000,
          currency: "usd",
          metadata: { orderId, churchId: other.churchId },
        },
      },
    };
    mocks.event.mockReturnValue(event);
    const res = await webhook(
      new NextRequest("http://localhost/api/webhooks/stripe", {
        method: "POST",
        headers: { "stripe-signature": "t" },
        body: JSON.stringify(event),
      }),
    );
    expect(res.status).toBe(200);
    expect((await state(orderId)).payment).toBe("PENDING");
  });

  it("ignores a payment this app does not know", async () => {
    await failed("pi_somebody_else", "re_x");
  });
});
