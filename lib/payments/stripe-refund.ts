import { db } from "@/lib/db";
import { sendOrderNotification } from "@/lib/notifications/email";
import { recordFailedRefund } from "@/lib/payments/failed-refund";
import { getStripeForChurch } from "@/lib/stripe/client";
import type Stripe from "stripe";

/**
 * Auto-refund side effect handler.
 * Called when an order transitions to CANCELED or REFUNDED via the state machine
 * (e.g., customer self-cancel, no-show sweep).
 */
export async function handleStripeRefundEffect(orderId: string): Promise<void> {
  try {
    await refundCapturedPayment(orderId);
  } catch (err) {
    console.error("[stripe-refund] auto-refund failed", { orderId, err });
  }
}

/**
 * Refunds what is left of the order's captured card payment, records it and tells
 * the customer. Safe to call again, and alongside itself: Stripe sees one
 * idempotency key per payment and the record is written once. Throws when the money
 * may not have gone back, so that a webhook can ask to be sent again.
 */
export async function refundCapturedPayment(orderId: string): Promise<void> {
  const order = (await (db.order.findUnique as PrismaBypass)({
    where: { id: orderId },
    select: {
      id: true,
      churchId: true,
      payments: {
        where: { status: "CAPTURED" },
        select: { id: true, method: true, amount: true, externalId: true },
        orderBy: { createdAt: "desc" },
        take: 1,
      },
      refunds: {
        // PENDING too: an unconfirmed staff refund keeps its own record of that money.
        where: { status: { in: ["COMPLETED", "PENDING"] } },
        select: { id: true, amount: true },
      },
    },
    _bypassTenancyCheck: true,
  })) as {
    id: string;
    churchId: string;
    payments: Array<{ id: string; method: string; amount: number; externalId: string | null }>;
    refunds: Array<{ id: string; amount: number }>;
  } | null;

  const payment = order?.payments[0];
  if (!order || !payment?.externalId) return;
  if (payment.method !== "STRIPE_CARD" && payment.method !== "STRIPE_OTHER") return;

  const stripe = await getStripeForChurch(order.churchId);
  if (!stripe) throw new Error("Stripe is not configured for this church");

  const refund = await refundAtStripe(stripe, payment.id, payment.externalId);
  if (refund?.status === "failed" || refund?.status === "canceled") {
    await recordFailedRefund(orderId, { id: refund.id, amount: refund.amount });
    await leaveToStaff(db, payment.id);
    return;
  }
  const unrecorded = payment.amount - order.refunds.reduce((sum, r) => sum + r.amount, 0);
  const recorded = await db.$transaction(async (tx) => {
    // First, as every writer of refunds does: a failure event then waits for this record,
    // and a staff refund cannot lock the order and the payment in the other order.
    await tx.$queryRaw`SELECT id FROM orders WHERE id = ${orderId} FOR NO KEY UPDATE`;
    const known =
      refund &&
      (await tx.refund.findFirst({
        where: { orderId, externalId: refund.id },
        select: { status: true },
      }));
    if (known) {
      if (known.status === "FAILED") await leaveToStaff(tx, payment.id);
      return false;
    }
    // A dashboard refund can fail while this one is under way, and then not all has gone back.
    const rows = refund
      ? await tx.refund.findMany({ where: { orderId }, select: { status: true, amount: true } })
      : [];
    const back = rows.reduce((sum, r) => sum + (r.status === "FAILED" ? 0 : r.amount), 0);
    const short =
      !!refund && rows.some((r) => r.status === "FAILED") && back + refund.amount < payment.amount;
    const { count } = await tx.payment.updateMany({
      where: { id: payment.id, status: "CAPTURED" },
      data: { status: short ? "PARTIALLY_REFUNDED" : "REFUNDED" },
    });
    // Another refund failing meanwhile moves the payment on; this one still went out.
    if (count === 0 && !refund) return false;
    const amount = refund?.amount ?? unrecorded;
    if (amount <= 0) return true;
    await tx.refund.create({
      data: {
        orderId,
        paymentId: payment.id,
        amount,
        reason: "Order canceled — automatic refund",
        status: "COMPLETED",
        externalId: refund?.id ?? null,
      },
    });
    return true;
  });
  if (recorded) await sendOrderNotification(orderId, "PAYMENT_REFUNDED");
}

/** The key only ever answers with the refund that failed, so the sweep must stop asking. */
async function leaveToStaff(client: Pick<typeof db, "payment">, paymentId: string) {
  await client.payment.updateMany({
    where: { id: paymentId, status: "CAPTURED" },
    data: { status: "PARTIALLY_REFUNDED" },
  });
}

/** Null when Stripe says it is all refunded already and no longer which refund did it. */
async function refundAtStripe(
  stripe: Stripe,
  paymentId: string,
  paymentIntent: string,
): Promise<Stripe.Refund | null> {
  try {
    // No amount: Stripe returns what is left, after anything refunded in its dashboard.
    return await stripe.refunds.create(
      { payment_intent: paymentIntent },
      // The webhook and the sweep try again, so do not wait long for Stripe here.
      { idempotencyKey: `order-refund-${paymentId}`, timeout: 10_000, maxNetworkRetries: 0 },
    );
  } catch (err) {
    // An earlier try went through, longer ago than Stripe remembers the key.
    if ((err as { code?: string }).code === "charge_already_refunded") return null;
    throw err;
  }
}
