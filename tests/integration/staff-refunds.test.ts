import { POST as refundRoute } from "@/app/api/orders/[orderId]/refund/route";
import { PATCH as statusRoute } from "@/app/api/orders/[orderId]/status/route";
import { POST as bulkStatus } from "@/app/api/orders/bulk-status/route";
import { sendOrderNotification } from "@/lib/notifications/email";
import { refundBeforeMarking } from "@/lib/payments/refund-before-marking";
import { retryRefunds } from "@/lib/payments/retry-refunds";
import { settleRefund } from "@/lib/payments/staff-refund";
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

interface FakeRefund {
  id: string;
  payment_intent: string;
  amount: number;
  status: string;
  metadata: Record<string, string>;
}

/** Stripe as far as refunds go: it keeps them, repeats itself for a key and never gives back more than was paid. */
const stripe = vi.hoisted(() => {
  const state = {
    churchId: "",
    session: null as unknown,
    refunds: [] as FakeRefund[],
    keys: new Map<string, FakeRefund>(),
    keysSent: [] as string[],
    /** Thrown by the next create: before the refund is made, or after. */
    refuse: null as unknown,
    loseAnswer: false,
    /** Thrown by the next list. */
    listRefuse: null as unknown,
    /** How many of the next lists come back without the refunds yet. */
    hidden: 0,
    answerStatus: "succeeded",
    captured: 1000,
  };
  const create = vi.fn(async (body: FakeRefund, opts: { idempotencyKey: string }) => {
    state.keysSent.push(opts.idempotencyKey);
    await new Promise((done) => setTimeout(done, 50));
    if (state.refuse) {
      const err = state.refuse;
      state.refuse = null;
      throw err;
    }
    let made = state.keys.get(opts.idempotencyKey);
    if (!made) {
      const given = state.refunds
        .filter((r) => r.payment_intent === body.payment_intent)
        .reduce((sum, r) => sum + r.amount, 0);
      const amount = body.amount ?? state.captured - given;
      if (amount <= 0 || given + amount > state.captured) {
        throw Object.assign(new Error("Charge has already been refunded."), {
          statusCode: 400,
          code: "charge_already_refunded",
        });
      }
      made = {
        id: `re_${Math.random().toString(36).slice(2)}`,
        payment_intent: body.payment_intent,
        amount,
        status: state.answerStatus,
        metadata: body.metadata ?? {},
      };
      state.refunds.push(made);
      state.keys.set(opts.idempotencyKey, made);
    }
    if (state.loseAnswer) {
      state.loseAnswer = false;
      throw Object.assign(new Error("Request timed out"), { type: "StripeConnectionError" });
    }
    return made;
  });
  const list = vi.fn(async ({ payment_intent }: { payment_intent: string }) => {
    if (state.listRefuse) {
      const err = state.listRefuse;
      state.listRefuse = null;
      throw err;
    }
    if (state.hidden > 0) {
      state.hidden--;
      return { data: [] as FakeRefund[] };
    }
    return { data: state.refunds.filter((r) => r.payment_intent === payment_intent) };
  });
  return { state, create, list };
});

vi.mock("@/lib/auth", () => ({ auth: async () => stripe.state.session }));
vi.mock("@/lib/notifications/email", () => ({
  sendOrderNotification: vi.fn(),
  sendStaffNewOrderEmail: vi.fn(),
}));
vi.mock("@/lib/stripe/client", () => ({
  // Other test files share this database, so only this file's church has Stripe here.
  getStripeForChurch: async (churchId: string) =>
    churchId === stripe.state.churchId
      ? { refunds: { create: stripe.create, list: stripe.list } }
      : null,
}));

describe.skipIf(!process.env.DATABASE_URL)("refunds made by staff", () => {
  let church: Church;
  let staff: unknown;
  let admin: unknown;
  let customerId: string;
  let number = 0;

  beforeAll(async () => {
    process.env.NEXTAUTH_SECRET = "test-secret";
    church = await makeChurch();
    stripe.state.churchId = church.churchId;
    for (const role of ["STAFF", "ADMIN"] as const) {
      const user = await makeUser(role.toLowerCase());
      await raw.membership.create({
        data: { userId: user.id, churchId: church.churchId, roles: [role] },
      });
      if (role === "STAFF") staff = await sessionFor(user.id);
      else admin = await sessionFor(user.id);
    }
    const customer = await raw.customer.create({
      data: { churchId: church.churchId, name: "Guest" },
    });
    customerId = customer.id;
  });
  afterAll(async () => {
    await raw.refund.deleteMany({ where: { order: { churchId: church.churchId } } });
    await raw.auditLog.deleteMany({ where: { churchId: church.churchId } });
    await cleanUp();
  });
  beforeEach(async () => {
    Object.assign(stripe.state, {
      session: admin,
      refuse: null,
      loseAnswer: false,
      listRefuse: null,
      hidden: 0,
      answerStatus: "succeeded",
    });
    vi.mocked(sendOrderNotification).mockClear();
    stripe.create.mockClear();
    await setCap(5000);
  });

  const setCap = (staffRefundCapCents: number) =>
    raw.churchSettings.update({
      where: { churchId: church.churchId },
      data: { staffRefundCapCents },
    });

  /** A $10 order paid by card. */
  async function paid(status: OrderStatus = "COMPLETED") {
    const order = await raw.order.create({
      data: {
        churchId: church.churchId,
        catalogId: church.catalogId,
        customerId,
        number: ++number,
        status,
        fulfillment: "PICKUP",
        channel: "ONLINE",
        currency: "USD",
        receiptLanguageVersion: 1,
        subtotal: 1000,
        tax: 0,
        tip: 0,
        total: 1000,
        payments: {
          create: {
            method: "STRIPE_CARD",
            status: "CAPTURED",
            amount: 1000,
            currency: "USD",
            externalId: `pi_${church.churchId}_${number}`,
          },
        },
      },
    });
    return order.id;
  }

  const send = async (orderId: string, body: unknown) => {
    const res = await refundRoute(post("/x", body), params({ orderId }));
    const json = (await res.json()) as { error?: string };
    return { status: res.status, error: json.error };
  };
  const refund = (orderId: string, amountCents: number, expectedRefundedCents = 0) =>
    send(orderId, { amountCents, expectedRefundedCents });
  const refundAll = (orderId: string, expectedRefundedCents = 0) =>
    send(orderId, { refundAll: true, expectedRefundedCents });
  const setStatus = (orderId: string, status: OrderStatus) =>
    statusRoute(
      new NextRequest("http://localhost:3000/x", {
        method: "PATCH",
        body: JSON.stringify({ status }),
      }),
      params({ orderId }),
    );
  const bulk = async (orderId: string, targetStatus: OrderStatus) =>
    (await bulkStatus(post("/x", { orderIds: [orderId], targetStatus }))).json();

  const row = (id: string) =>
    raw.order.findUniqueOrThrow({
      where: { id },
      include: { payments: true, refunds: { orderBy: { createdAt: "asc" } } },
    });
  const atStripe = async (orderId: string) => {
    const intent = (await row(orderId)).payments[0]?.externalId;
    return stripe.state.refunds.filter((r) => r.payment_intent === intent).map((r) => r.amount);
  };

  // ── 1: one refund per decision ──────────────────────────────────────────
  it("refunds once for a double click", async () => {
    const id = await paid();

    const both = await Promise.all([refund(id, 400), refund(id, 400)]);

    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await atStripe(id)).toEqual([400]);
  });

  it("never lets two refunds at once pass what was paid", async () => {
    const id = await paid();

    const both = await Promise.all([refund(id, 700), refund(id, 600)]);

    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(await atStripe(id)).toHaveLength(1);
  });

  it("does not refund again when a request whose answer was lost is sent again", async () => {
    const id = await paid();
    stripe.state.loseAnswer = true;
    const first = await refund(id, 400);
    expect(first.status).toBe(502);
    expect(first.error).toContain("could not confirm");
    expect((await row(id)).refunds.map((r) => r.status)).toEqual(["PENDING"]);

    expect((await refund(id, 400)).status).toBe(409);
    const pending = (await row(id)).refunds[0]?.id as string;
    expect((await send(id, { retryRefundId: pending })).status).toBe(200);

    expect(await atStripe(id)).toEqual([400]);
    expect((await row(id)).refunds.map((r) => r.status)).toEqual(["COMPLETED"]);
  });

  it("lets two partial refunds of the same amount be made one after the other", async () => {
    const id = await paid();
    stripe.state.keysSent.length = 0;

    expect((await refund(id, 300)).status).toBe(200);
    expect((await refund(id, 300, 300)).status).toBe(200);

    expect(await atStripe(id)).toEqual([300, 300]);
    const rows = (await row(id)).refunds;
    expect(stripe.state.keysSent).toEqual(rows.map((r) => `refund-${r.id}`));
  });

  it("asks for a reload when the page does not say what it showed as refunded", async () => {
    const id = await paid();
    expect((await send(id, { amountCents: 100 })).status).toBe(400);
    expect(await atStripe(id)).toEqual([]);
  });

  // ── 2: never more than was paid ─────────────────────────────────────────
  it("refuses a refund that would pass what was paid", async () => {
    const id = await paid();
    await refund(id, 700);
    expect((await refund(id, 700, 700)).status).toBe(422);
    expect(await atStripe(id)).toEqual([700]);
  });

  it("counts what was refunded in the Stripe dashboard", async () => {
    const id = await paid();
    const intent = (await row(id)).payments[0]?.externalId as string;
    stripe.state.refunds.push({
      id: `re_dash_${id}`,
      payment_intent: intent,
      amount: 800,
      status: "succeeded",
      metadata: {},
    });

    expect((await refund(id, 400)).status).toBe(409);
    expect((await refund(id, 400, 800)).status).toBe(422);
    expect(stripe.create).not.toHaveBeenCalled();
    expect((await refundAll(id, 800)).status).toBe(200);
    expect(await atStripe(id)).toEqual([800, 200]);
    expect((await row(id)).refunds.map((r) => r.amount)).toEqual([800, 200]);
  });

  it("records nothing twice for an order already refunded in the dashboard", async () => {
    const id = await paid();
    const intent = (await row(id)).payments[0]?.externalId as string;
    stripe.state.refunds.push({
      id: `re_all_${id}`,
      payment_intent: intent,
      amount: 1000,
      status: "succeeded",
      metadata: {},
    });

    expect((await setStatus(id, "REFUNDED")).status).toBe(200);

    expect(stripe.create).not.toHaveBeenCalled();
    const order = await row(id);
    expect(order.status).toBe("REFUNDED");
    expect(order.payments[0]?.status).toBe("REFUNDED");
    expect(order.refunds.map((r) => r.amount)).toEqual([1000]);
  });

  // ── 3 ───────────────────────────────────────────────────────────────────
  it("sends Stripe the rest when everything is refunded after a part", async () => {
    const id = await paid();
    await refund(id, 400);

    expect((await refundAll(id, 400)).status).toBe(200);

    expect(await atStripe(id)).toEqual([400, 600]);
    const order = await row(id);
    expect(order.status).toBe("REFUNDED");
    expect(order.payments[0]?.status).toBe("REFUNDED");
  });

  it("can still send the rest of an order an earlier version only marked refunded", async () => {
    const id = await paid("REFUNDED");
    const payment = (await row(id)).payments[0] as { id: string; externalId: string };
    await raw.payment.update({ where: { id: payment.id }, data: { status: "PARTIALLY_REFUNDED" } });
    stripe.state.refunds.push({
      id: `re_old_${id}`,
      payment_intent: payment.externalId,
      amount: 300,
      status: "succeeded",
      metadata: {},
    });
    const old = { orderId: id, reason: "Refund", status: "COMPLETED" as const };
    await raw.refund.createMany({
      data: [
        { ...old, paymentId: payment.id, amount: 300, externalId: `re_old_${id}` },
        // What "refund all" wrote without ever calling Stripe.
        { ...old, amount: 1000 },
      ],
    });

    expect((await refundAll(id, 300)).status).toBe(200);

    expect(await atStripe(id)).toEqual([300, 700]);
  });

  // ── 4: the staff limit ──────────────────────────────────────────────────
  it("keeps staff under their limit on the order, in bulk and on the refund route", async () => {
    await setCap(500);
    stripe.state.session = staff;
    const id = await paid();

    expect((await setStatus(id, "REFUNDED")).status).toBe(403);
    expect(await bulk(id, "REFUNDED")).toEqual({
      updated: 0,
      failed: 1,
      failures: expect.any(Array),
    });
    expect((await refundAll(id)).status).toBe(403);
    expect(stripe.create).not.toHaveBeenCalled();
    expect((await row(id)).status).toBe("COMPLETED");
  });

  it("counts several small refunds against the staff limit", async () => {
    await setCap(500);
    stripe.state.session = staff;
    const id = await paid();

    expect((await refund(id, 300)).status).toBe(200);
    expect((await refund(id, 300, 300)).status).toBe(403);
    expect((await refund(id, 200, 300)).status).toBe(200);
    expect(await atStripe(id)).toEqual([300, 200]);
  });

  it.each([
    [
      "on the order",
      async (id: string) => expect((await setStatus(id, "REFUNDED")).status).toBe(200),
    ],
    [
      "in bulk",
      async (id: string) =>
        expect(await bulk(id, "REFUNDED")).toEqual({ updated: 1, failed: 0, failures: [] }),
    ],
  ])("lets staff within their limit refund %s, and pays it back", async (_where, mark) => {
    stripe.state.session = staff;
    const id = await paid();

    await mark(id);

    expect(await atStripe(id)).toEqual([1000]);
    expect((await row(id)).status).toBe("REFUNDED");
  });

  // ── 5 ───────────────────────────────────────────────────────────────────
  it("does not let staff cancel in bulk what they cannot cancel on the order", async () => {
    stripe.state.session = staff;
    const id = await paid("IN_KITCHEN");

    expect((await setStatus(id, "CANCELED")).status).toBe(403);
    expect(await bulk(id, "CANCELED")).toEqual({
      updated: 0,
      failed: 1,
      failures: expect.any(Array),
    });
    expect((await row(id)).status).toBe("IN_KITCHEN");
  });

  // ── 6: a refusal ────────────────────────────────────────────────────────
  const refusal = () =>
    Object.assign(new Error("Insufficient funds in your Stripe balance."), { statusCode: 400 });

  it("says so when Stripe refuses, and lets the refund be made again", async () => {
    const id = await paid();
    stripe.state.refuse = refusal();

    const first = await refundAll(id);

    expect(first.status).toBe(502);
    expect(first.error).toContain("Nothing was refunded");
    const order = await row(id);
    expect(order.status).toBe("COMPLETED");
    expect(order.payments[0]?.status).toBe("CAPTURED");
    expect(order.refunds.map((r) => r.status)).toEqual(["FAILED"]);
    expect((await refundAll(id)).status).toBe(200);
    expect(await atStripe(id)).toEqual([1000]);
  });

  it("does not mark an order refunded from its status when Stripe refuses", async () => {
    const id = await paid();
    stripe.state.refuse = refusal();

    expect((await setStatus(id, "REFUNDED")).status).toBe(502);

    expect((await row(id)).status).toBe("COMPLETED");
  });

  // ── 7: a crash between Stripe and the database ──────────────────────────
  async function leftPending(orderId: string) {
    const payment = (await row(orderId)).payments[0];
    return raw.refund.create({
      data: {
        orderId,
        paymentId: payment?.id,
        amount: 1000,
        reason: "Refund",
        createdAt: new Date(Date.now() - 10 * 60 * 1000),
      },
    });
  }

  it("finishes a refund Stripe made just before a crash, without sending it again", async () => {
    const id = await paid();
    const pending = await leftPending(id);
    stripe.state.refunds.push({
      id: `re_crash_${id}`,
      payment_intent: (await row(id)).payments[0]?.externalId as string,
      amount: 1000,
      status: "succeeded",
      metadata: { refundId: pending.id },
    });

    await retryRefunds();

    expect(stripe.create).not.toHaveBeenCalled();
    const order = await row(id);
    expect(order.status).toBe("REFUNDED");
    expect(order.refunds.map((r) => [r.status, r.externalId])).toEqual([
      ["COMPLETED", `re_crash_${id}`],
    ]);
  });

  it("sends a refund that a crash kept from reaching Stripe", async () => {
    const id = await paid();
    const pending = await leftPending(id);

    await retryRefunds();

    expect(await atStripe(id)).toEqual([1000]);
    expect(stripe.create.mock.calls[0]?.[1]).toMatchObject({
      idempotencyKey: `refund-${pending.id}`,
    });
    expect((await row(id)).status).toBe("REFUNDED");
  });

  // ── A refund Stripe made is never taken for refused ─────────────────────
  const stripeError = (statusCode: number, message = "No.") =>
    Object.assign(new Error(message), { statusCode });
  const pendingRow = async (orderId: string) =>
    (await row(orderId)).refunds.find((r) => r.status === "PENDING")?.id as string;
  const statuses = async (orderId: string) => (await row(orderId)).refunds.map((r) => r.status);
  const age = (orderId: string) =>
    raw.refund.updateMany({
      where: { orderId },
      data: { createdAt: new Date(Date.now() - 10 * 60 * 1000) },
    });
  const emails = (orderId: string) =>
    vi
      .mocked(sendOrderNotification)
      .mock.calls.filter(([id, kind]) => id === orderId && kind === "PAYMENT_REFUNDED").length;

  async function unanswered(amountCents: number) {
    const id = await paid();
    stripe.state.loseAnswer = true;
    await refund(id, amountCents);
    return { id, refundId: await pendingRow(id) };
  }

  it.each([401, 403, 429])(
    "keeps an unconfirmed refund when reading it back answers %i",
    async (code) => {
      const { id, refundId } = await unanswered(300);
      stripe.state.listRefuse = stripeError(code);

      const again = await send(id, { retryRefundId: refundId });

      expect(again.status).toBe(502);
      expect(again.error).toContain("could not confirm");
      expect(await statuses(id)).toEqual(["PENDING"]);
      expect((await refund(id, 300)).status).toBe(409);
      expect((await send(id, { retryRefundId: refundId })).status).toBe(200);
      expect(await atStripe(id)).toEqual([300]);
    },
  );

  it.each([401, 409, 429])(
    "keeps an unconfirmed refund when sending it again answers %i",
    async (code) => {
      const { id, refundId } = await unanswered(300);
      stripe.state.hidden = 1;
      stripe.state.refuse = stripeError(code);

      expect((await send(id, { retryRefundId: refundId })).status).toBe(502);

      expect(await statuses(id)).toEqual(["PENDING"]);
      expect((await send(id, { retryRefundId: refundId })).status).toBe(200);
      expect(await atStripe(id)).toEqual([300]);
    },
  );

  it("finishes a full refund in a later sweep when one sweep was turned away", async () => {
    const { id } = await unanswered(1000);
    await age(id);
    stripe.state.listRefuse = stripeError(429);
    await retryRefunds();
    expect(await statuses(id)).toEqual(["PENDING"]);

    await retryRefunds();

    expect(await statuses(id)).toEqual(["COMPLETED"]);
    expect((await row(id)).status).toBe("REFUNDED");
    expect(await atStripe(id)).toEqual([1000]);
  });

  it("tells what Stripe said without any key, and whom to ask", async () => {
    const id = await paid();
    stripe.state.refuse = stripeError(401, "Invalid API Key provided: sk_test_********abcd");

    const { error } = await refund(id, 300);

    expect(error).toContain("Invalid API Key provided");
    expect(error).toContain("administrator");
    expect(error).not.toMatch(/sk_|abcd/);
  });

  it("looks again before believing that our own refund was refused", async () => {
    const { id, refundId } = await unanswered(1000);
    // Long enough ago that Stripe has forgotten the key, and its list is behind.
    stripe.state.keys.clear();
    stripe.state.hidden = 1;

    expect((await send(id, { retryRefundId: refundId })).status).toBe(200);

    expect(await statuses(id)).toEqual(["COMPLETED"]);
  });

  it("keeps the refund unconfirmed while Stripe says refunded and shows none", async () => {
    const { id, refundId } = await unanswered(1000);
    stripe.state.keys.clear();
    stripe.state.hidden = 2;

    expect((await send(id, { retryRefundId: refundId })).status).toBe(502);

    expect(await statuses(id)).toEqual(["PENDING"]);
  });

  it("gives a refund found at Stripe its own row when ours was marked refused", async () => {
    const { id, refundId } = await unanswered(300);
    await raw.refund.update({ where: { id: refundId }, data: { status: "FAILED" } });

    expect((await refund(id, 300)).status).toBe(409);

    expect(await statuses(id)).toEqual(["FAILED", "COMPLETED"]);
    expect(await atStripe(id)).toEqual([300]);
  });

  it.each(["list", "answer"])("believes Stripe's %s that a refund failed", async (where) => {
    let id: string;
    if (where === "answer") {
      id = await paid();
      stripe.state.answerStatus = "failed";
      expect((await refund(id, 300)).status).toBe(502);
    } else {
      const lost = await unanswered(300);
      id = lost.id;
      const made = stripe.state.refunds.at(-1) as FakeRefund;
      made.status = "failed";
      expect((await send(id, { retryRefundId: lost.refundId })).status).toBe(502);
    }
    expect(await statuses(id)).toEqual(["FAILED"]);
  });

  // ── Who may, and on what ────────────────────────────────────────────────
  it("does not try again a refund that belongs to another order", async () => {
    const { refundId } = await unanswered(300);
    const other = await paid();
    stripe.create.mockClear();

    expect((await send(other, { retryRefundId: refundId })).status).toBe(404);
    expect(stripe.create).not.toHaveBeenCalled();
  });

  it("holds staff to their limit when they try a refund again", async () => {
    const { id, refundId } = await unanswered(1000);
    await setCap(500);
    stripe.state.session = staff;
    stripe.create.mockClear();

    expect((await send(id, { retryRefundId: refundId })).status).toBe(403);
    expect(stripe.create).not.toHaveBeenCalled();
  });

  it("asks for the refund right, not the update right, to mark an order refunded", async () => {
    const user = await makeUser("cook");
    await raw.membership.create({
      data: { userId: user.id, churchId: church.churchId, roles: ["COOK"] },
    });
    stripe.state.session = await sessionFor(user.id);
    const id = await paid();

    expect((await setStatus(id, "REFUNDED")).status).toBe(403);

    const denied = await raw.auditLog.findMany({ where: { actorId: user.id } });
    expect(denied.map((log) => log.action)).toEqual(["order.refund"]);
  });

  it("refuses to mark refunded from a status that cannot become it", async () => {
    const request = {
      orderId: await paid("DRAFT"),
      churchId: church.churchId,
      actorId: "someone",
      roles: ["STAFF" as const],
    };
    expect(await refundBeforeMarking({ ...request, from: "DRAFT" })).toMatchObject({
      ok: false,
      status: 422,
    });
    expect(await refundBeforeMarking({ ...request, from: "REFUNDED" })).toMatchObject({ ok: true });
  });

  it("refuses a card payment that has no Stripe reference", async () => {
    const id = await paid();
    await raw.payment.updateMany({ where: { orderId: id }, data: { externalId: null } });

    expect((await refundAll(id)).status).toBe(422);
    expect((await setStatus(id, "REFUNDED")).status).toBe(422);

    const order = await row(id);
    expect(order.status).toBe("COMPLETED");
    expect(order.refunds).toEqual([]);
  });

  // ── The email, and the records around it ────────────────────────────────
  it("says by email that the card was refunded only when it was", async () => {
    const card = await paid();
    await refundAll(card);
    const cash = await paid();
    await raw.payment.updateMany({
      where: { orderId: cash },
      data: { method: "CASH", externalId: null },
    });

    expect((await refundAll(cash)).status).toBe(200);

    expect([emails(card), emails(cash)]).toEqual([1, 0]);
  });

  it("writes no second record or email when the automatic refund meets an unconfirmed one", async () => {
    const { id, refundId } = await unanswered(1000);
    stripe.state.keys.clear();

    await refundCapturedPayment(id);
    expect((await send(id, { retryRefundId: refundId })).status).toBe(200);

    expect((await row(id)).refunds.map((r) => [r.status, r.amount])).toEqual([["COMPLETED", 1000]]);
    expect(emails(id)).toBeLessThanOrEqual(1);
  });

  it("still sends the money back when the unconfirmed refund was never made", async () => {
    const id = await paid();
    await leftPending(id);

    await refundCapturedPayment(id);
    expect(await atStripe(id)).toEqual([1000]);
    await retryRefunds();

    expect(await statuses(id)).toEqual(["FAILED", "COMPLETED"]);
    expect(await atStripe(id)).toEqual([1000]);
    expect(emails(id)).toBe(1);
  });

  it("sends no second email when the automatic refund finishes at the same moment", async () => {
    const { id, refundId } = await unanswered(1000);
    let retry: Promise<unknown> | undefined;
    // The automatic refund's transaction, still open while "Try again" records its answer.
    await raw.$transaction(async (tx) => {
      await tx.payment.updateMany({ where: { orderId: id }, data: { status: "REFUNDED" } });
      retry = settleRefund(refundId);
      await new Promise((resolve) => setTimeout(resolve, 500));
    });
    await retry;

    expect((await row(id)).refunds.map((r) => r.status)).toEqual(["COMPLETED"]);
    expect(emails(id)).toBe(0);
  });

  it("leaves completed orders alone that still hold money or were settled long ago", async () => {
    const [setAside, second, old] = [await paid(), await paid(), await paid()];
    const back = (ago: number) => ({
      status: "REFUNDED" as const,
      updatedAt: new Date(Date.now() - ago),
    });
    const [tenMinutes, eightDays] = [10 * 60 * 1000, 8 * 24 * 60 * 60 * 1000];
    await raw.payment.updateMany({
      where: { orderId: setAside },
      data: { ...back(tenMinutes), status: "PARTIALLY_REFUNDED" },
    });
    await raw.payment.updateMany({ where: { orderId: second }, data: back(tenMinutes) });
    await raw.payment.create({
      data: {
        orderId: second,
        method: "CASH",
        status: "CAPTURED",
        amount: 500,
        currency: "USD",
      },
    });
    await raw.payment.updateMany({ where: { orderId: old }, data: back(eightDays) });

    await retryRefunds();

    for (const id of [setAside, second, old]) expect((await row(id)).status).toBe("COMPLETED");
  });

  it("marks a completed order refunded when its payment already is, without an email", async () => {
    const id = await paid();
    await raw.payment.updateMany({
      where: { orderId: id },
      data: { status: "REFUNDED", updatedAt: new Date(Date.now() - 10 * 60 * 1000) },
    });

    await retryRefunds();

    expect((await row(id)).status).toBe("REFUNDED");
    expect(emails(id)).toBe(0);
  });
});
