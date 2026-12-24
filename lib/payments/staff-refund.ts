import { db } from "@/lib/db";
import { sendOrderNotification } from "@/lib/notifications/email";
import { effectQueue } from "@/lib/orders/effect-queue";
import { InvalidTransitionError, transition } from "@/lib/orders/transitions";
import { getStripeForChurch } from "@/lib/stripe/client";
import type { Role } from "@prisma/client";
import type Stripe from "stripe";

export type RefundOutcome =
  | { ok: true; refundId: string | null }
  | { ok: false; status: number; error: string };

export interface RefundRequest {
  orderId: string;
  churchId: string;
  actorId: string;
  roles: readonly Role[];
  reason: string;
  /** Left out: everything that is still to be refunded. */
  amountCents?: number;
  /** What the person saw as refunded. A repeated or outdated request no longer matches. */
  expectedRefundedCents?: number;
  /** Record a refund made by hand when no card or cash payment was taken. */
  recordUnpaid?: boolean;
}

interface Payment {
  id: string;
  method: string;
  status: string;
  amount: number;
  externalId: string | null;
}

/** Money Stripe holds or held for an order, as opposed to cash and the like. */
const onStripe = (payment: Payment | null): payment is Payment & { externalId: string } =>
  !!payment?.externalId && (payment.method === "STRIPE_CARD" || payment.method === "STRIPE_OTHER");

// A person is waiting, and the same key can safely be sent again, so do not retry here.
const STRIPE_OPTS = { timeout: 10_000, maxNetworkRetries: 0 };

const dollars = (cents: number) => `$${(cents / 100).toFixed(2)}`;
const refuse = (status: number, error: string): RefundOutcome => ({ ok: false, status, error });

/** Stripe's own words, without the piece of a key they sometimes carry. */
const withoutKeys = (message: string) => message.replace(/\b(sk|rk|pk|whsec)_[\w*]+/g, "(key)");

/** What to add when Stripe did not give a plain answer. */
function stripeSaid(err: unknown): string {
  const { statusCode, message } = err as { statusCode?: number; message?: string };
  if (!statusCode || statusCode >= 500 || !message) return "";
  const keyTrouble = statusCode === 401 || statusCode === 403;
  return ` Stripe said: ${withoutKeys(message)}${keyTrouble ? " An administrator should check the Stripe key." : ""}`;
}

/**
 * Refunds money for staff. The refund is written down as PENDING before Stripe hears of it,
 * so two requests cannot both spend the same money and a crash leaves a trace. Its id is
 * the Stripe idempotency key: each refund decided on is sent once, however often it is tried.
 */
export async function refundOrder(request: RefundRequest): Promise<RefundOutcome> {
  const { orderId, churchId } = request;
  const order = (await (db.order.findFirst as PrismaBypass)({
    where: { id: orderId, churchId },
    select: {
      total: true,
      payments: {
        where: { status: { in: ["CAPTURED", "PARTIALLY_REFUNDED", "REFUNDED"] } },
        orderBy: { createdAt: "desc" },
        take: 1,
      },
    },
  })) as { total: number; payments: Payment[] } | null;
  if (!order) return refuse(404, "Order not found");

  const payment = order.payments[0] ?? null;
  const byCard = payment?.method === "STRIPE_CARD" || payment?.method === "STRIPE_OTHER";
  if (byCard && !payment.externalId && payment.status !== "REFUNDED") {
    return refuse(
      422,
      "This card payment has no Stripe reference, so it cannot be refunded here. Refund it in the Stripe dashboard.",
    );
  }
  let atStripe: Stripe.Refund[] = [];
  if (onStripe(payment) && payment.status !== "REFUNDED") {
    const stripe = await getStripeForChurch(churchId);
    if (!stripe) return refuse(422, "Stripe is not configured for this church");
    try {
      atStripe = await listRefunds(stripe, payment.externalId);
    } catch (err) {
      console.error("[staff-refund] could not read refunds", { orderId, err });
      return refuse(502, `Stripe could not be asked. Nothing was refunded.${stripeSaid(err)}`);
    }
  }

  const reserved = await reserve(request, order.total, payment, atStripe);
  if (!("row" in reserved)) return reserved;
  if (reserved.row === null) return { ok: true, refundId: null };
  return settleRefund(reserved.row);
}

async function listRefunds(stripe: Stripe, paymentIntent: string): Promise<Stripe.Refund[]> {
  // shortcut: the newest 100 refunds of one payment; page through them if an order ever has more.
  const page = await stripe.refunds.list(
    { payment_intent: paymentIntent, limit: 100 },
    STRIPE_OPTS,
  );
  return page.data.filter((r) => r.status !== "failed" && r.status !== "canceled");
}

/** Checks the request against what has been refunded and writes it down, one request at a time. */
function reserve(
  request: RefundRequest,
  orderTotal: number,
  payment: Payment | null,
  atStripe: Stripe.Refund[],
): Promise<{ row: string | null } | Extract<RefundOutcome, { ok: false }>> {
  const { orderId, expectedRefundedCents } = request;
  const stop = (status: number, error: string) => ({ ok: false as const, status, error });
  return db.$transaction(async (tx) => {
    // Held until this transaction ends, so a second request waits and then sees this one.
    await tx.$queryRaw`SELECT id FROM orders WHERE id = ${orderId} FOR UPDATE`;
    const rows = await tx.refund.findMany({ where: { orderId } });
    const paymentId = payment?.id ?? null;
    const mine = rows.filter((r) => r.paymentId === paymentId && r.status !== "FAILED");
    // Refunds made in the Stripe dashboard count too: write down the ones not seen before.
    const unseen = atStripe.filter(
      // A row marked FAILED does not speak for a refund Stripe shows: that one gets its own.
      (s) =>
        !rows.some(
          (r) => r.externalId === s.id || (r.status !== "FAILED" && r.id === s.metadata?.refundId),
        ),
    );
    for (const s of unseen) {
      mine.push(
        await tx.refund.create({
          data: {
            orderId,
            paymentId,
            amount: s.amount,
            reason: "Refunded in Stripe",
            status: "COMPLETED",
            externalId: s.id,
          },
        }),
      );
    }

    const done = mine.reduce((sum, r) => sum + r.amount, 0);
    const waiting = mine.find((r) => r.status === "PENDING");
    if (waiting) {
      return stop(
        409,
        `A refund of ${dollars(waiting.amount)} is not confirmed yet. Reload the page and try it again first.`,
      );
    }
    // All of it went back in Stripe: note that, so nothing later tries to refund it.
    if (payment && payment.status !== "REFUNDED" && done >= payment.amount) {
      await tx.payment.update({ where: { id: payment.id }, data: { status: "REFUNDED" } });
    }
    if (expectedRefundedCents !== undefined && expectedRefundedCents !== done) {
      return stop(409, "This order's refunds have changed. Reload the page and check.");
    }

    const left =
      payment?.status === "REFUNDED" ? 0 : Math.max(0, (payment?.amount ?? orderTotal) - done);
    const amount = request.amountCents ?? left;
    if (request.amountCents !== undefined || request.recordUnpaid) {
      if (amount <= 0) return stop(422, "Nothing is left to refund on this order.");
      if (amount > left) return stop(422, `Only ${dollars(left)} is left to refund.`);
    }
    const overLimit = await staffLimit(request, done + amount, tx);
    if (overLimit) return stop(403, overLimit);
    if (amount <= 0 || (!payment && !request.recordUnpaid)) return { row: null };

    const row = await tx.refund.create({
      data: {
        orderId,
        paymentId,
        amount,
        reason: request.reason,
        actorId: request.actorId,
        status: "PENDING",
      },
    });
    return { row: row.id };
  });
}

/** Why a STAFF member may not have this much refunded on one order in total, or null. */
export async function staffLimit(
  { roles, churchId }: { roles: readonly Role[]; churchId: string },
  totalCents: number,
  /** Inside a transaction: its own client, so no second connection is needed. */
  client: Pick<typeof db, "churchSettings"> = db,
): Promise<string | null> {
  if (roles.includes("ADMIN") || roles.includes("OWNER")) return null;
  const settings = await client.churchSettings.findUnique({
    where: { churchId },
    select: { staffRefundCapCents: true },
  });
  const cap = settings?.staffRefundCapCents ?? 5000;
  if (cap <= 0 || totalCents <= cap) return null;
  return `Staff refunds are limited to ${dollars(cap)} per order. Contact an admin for larger refunds.`;
}

/**
 * Carries a PENDING refund to its end: finds it at Stripe or sends it, then records the
 * answer. Safe to call again, and alongside itself.
 */
export async function settleRefund(refundId: string): Promise<RefundOutcome> {
  const row = await db.refund.findUnique({
    where: { id: refundId },
    include: { payment: true, order: { select: { churchId: true } } },
  });
  if (!row || row.status === "FAILED") return refuse(409, "Reload the page and check.");
  if (row.status === "COMPLETED") return { ok: true, refundId };

  let stripeRefundId: string | null = null;
  if (onStripe(row.payment)) {
    const stripe = await getStripeForChurch(row.order.churchId);
    if (!stripe) return refuse(422, "Stripe is not configured for this church");
    try {
      const made = await findOrSend(stripe, row.payment, row);
      if (typeof made === "string") return fail(refundId, made);
      stripeRefundId = made.id;
    } catch (err) {
      console.error("[staff-refund] refund not confirmed", { orderId: row.orderId, err });
      return refuse(
        502,
        `Stripe could not confirm the refund.${stripeSaid(err)} Use Try again on this order: it cannot be sent twice.`,
      );
    }
  }

  await complete(row.orderId, refundId, stripeRefundId);
  return { ok: true, refundId };
}

/**
 * The refund at Stripe, sent now if it is not there yet, or why Stripe says no. Throws
 * whenever it may have gone through: only a 400 or 402 to sending it is a real no.
 */
async function findOrSend(
  stripe: Stripe,
  payment: { externalId: string; amount: number },
  row: { id: string; amount: number },
): Promise<Stripe.Refund | string> {
  const list = async () =>
    (await stripe.refunds.list({ payment_intent: payment.externalId, limit: 100 }, STRIPE_OPTS))
      .data;
  const failed = (r: Stripe.Refund) => r.status === "failed" || r.status === "canceled";
  const answer = (r: Stripe.Refund) => (failed(r) ? "the card refund did not go through" : r);
  const ours = (r: Stripe.Refund) => r.metadata?.refundId === row.id;

  const seen = (await list()).find(ours);
  if (seen) return answer(seen);
  try {
    return answer(
      await stripe.refunds.create(
        { payment_intent: payment.externalId, amount: row.amount, metadata: { refundId: row.id } },
        { ...STRIPE_OPTS, idempotencyKey: `refund-${row.id}` },
      ),
    );
  } catch (err) {
    const { statusCode, code, message } = err as Stripe.errors.StripeError;
    if (statusCode !== 400 && statusCode !== 402) throw err;
    // Our own earlier try may be why: look again before believing it.
    const now = await list();
    const late = now.find(ours);
    if (late) return answer(late);
    const returned = now.filter((r) => !failed(r)).reduce((sum, r) => sum + r.amount, 0);
    // "Already refunded" with nothing to show for it proves nothing.
    if (code === "charge_already_refunded" && returned < payment.amount) throw err;
    return withoutKeys(message ?? "no reason given");
  }
}

async function fail(refundId: string, why: string): Promise<RefundOutcome> {
  await db.refund.updateMany({
    where: { id: refundId, status: "PENDING" },
    data: { status: "FAILED" },
  });
  return refuse(502, `Stripe refused the refund: ${why}. Nothing was refunded.`);
}

/** Records that the money went back and, when all of it did, marks the order refunded. */
async function complete(orderId: string, refundId: string, externalId: string | null) {
  const finished = await db.$transaction(async (tx) => {
    const { count } = await tx.refund.updateMany({
      where: { id: refundId, status: "PENDING" },
      data: { status: "COMPLETED", externalId },
    });
    if (count === 0) return null;
    // Wait for an automatic refund that is finishing, or both would email the customer.
    await tx.$queryRaw`SELECT p.id FROM payments p JOIN refunds r ON r."paymentId" = p.id WHERE r.id = ${refundId} FOR UPDATE OF p`;
    const row = await tx.refund.findUniqueOrThrow({
      where: { id: refundId },
      include: { payment: true, order: { select: { total: true } } },
    });
    const sum = await tx.refund.aggregate({
      where: { orderId, paymentId: row.paymentId, status: "COMPLETED" },
      _sum: { amount: true },
    });
    // The automatic refund may have returned everything, and said so, while this one waited.
    const told = row.payment?.status === "REFUNDED";
    const full = told || (sum._sum.amount ?? 0) >= (row.payment?.amount ?? row.order.total);
    if (row.paymentId) {
      await tx.payment.update({
        where: { id: row.paymentId },
        data: { status: full ? "REFUNDED" : "PARTIALLY_REFUNDED" },
      });
    }
    const email = !told && onStripe(row.payment);
    return { full, email, actorId: row.actorId ?? undefined, reason: row.reason };
  });
  if (!finished?.full) return;

  try {
    await transition(orderId, "REFUNDED", {
      actorId: finished.actorId,
      reason: finished.reason,
      queue: effectQueue,
    });
  } catch (err) {
    // A canceled order stays canceled; its money has still gone back.
    if (!(err instanceof InvalidTransitionError)) throw err;
  }
  // The email says the card was refunded, so only when it was.
  if (finished.email) await sendOrderNotification(orderId, "PAYMENT_REFUNDED");
}
