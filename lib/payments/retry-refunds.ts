import { db } from "@/lib/db";
import { effectQueue } from "@/lib/orders/effect-queue";
import { transition } from "@/lib/orders/transitions";
import { settleRefund } from "@/lib/payments/staff-refund";
import { refundCapturedPayment } from "@/lib/payments/stripe-refund";

// Stripe repeats its first answer for a key, errors included, for a day or more.
const RETRY_DAYS = 7;
// The first refund of an order canceled a moment ago may still be under way.
const SETTLE_MS = 5 * 60 * 1000;
const PER_RUN = 25;

/** Changed within the retry days, and long enough ago that nothing is still at work on it. */
const recently = (now: number) => ({
  gte: new Date(now - RETRY_DAYS * 24 * 60 * 60 * 1000),
  lt: new Date(now - SETTLE_MS),
});

/**
 * Tries again the refunds of recently canceled orders that still hold the customer's money,
 * and finishes staff refunds that a crash or a silent Stripe left unconfirmed.
 */
export async function retryRefunds(): Promise<{ refunded: number; refundsFailed: number }> {
  const now = Date.now();
  const owed = (await (db.order.findMany as PrismaBypass)({
    where: {
      status: { in: ["CANCELED", "REFUNDED"] },
      payments: {
        some: {
          status: "CAPTURED",
          method: { in: ["STRIPE_CARD", "STRIPE_OTHER"] },
          externalId: { not: null },
        },
      },
      // When it was canceled, not when it was placed or last edited.
      events: {
        some: {
          toStatus: { in: ["CANCELED", "REFUNDED"] },
          createdAt: recently(now),
        },
      },
    },
    select: { id: true },
    // Cross-tenant on purpose: the sweep serves every church and returns only counts.
    _bypassTenancyCheck: true,
  })) as Array<{ id: string }>;

  // In random order, so refunds that keep failing cannot crowd out the rest.
  const batch = owed
    .map((order) => ({ ...order, at: Math.random() }))
    .sort((a, b) => a.at - b.at)
    .slice(0, PER_RUN);
  let refunded = 0;
  let refundsFailed = 0;
  for (const { id } of batch) {
    try {
      await refundCapturedPayment(id);
      refunded++;
    } catch (err) {
      refundsFailed++;
      console.error("[no-show-sweep] refund failed", { orderId: id, err });
    }
  }
  for (const id of await unconfirmed(now)) {
    try {
      const outcome = await settleRefund(id);
      if (outcome.ok) refunded++;
      else refundsFailed++;
    } catch (err) {
      refundsFailed++;
      console.error("[no-show-sweep] refund failed", { refundId: id, err });
    }
  }
  await markPaidBack(now);
  return { refunded, refundsFailed };
}

async function unconfirmed(now: number): Promise<string[]> {
  const rows = await db.refund.findMany({
    where: { status: "PENDING", createdAt: recently(now) },
    select: { id: true },
    take: PER_RUN,
  });
  return rows.map((row) => row.id);
}

/** Orders still COMPLETED although their payment went back: a crash came before the status. */
async function markPaidBack(now: number): Promise<void> {
  const orders = (await (db.order.findMany as PrismaBypass)({
    where: {
      status: "COMPLETED",
      payments: {
        some: { status: "REFUNDED", updatedAt: recently(now) },
        none: { status: { in: ["CAPTURED", "PARTIALLY_REFUNDED"] } },
      },
    },
    select: { id: true },
    take: PER_RUN,
    // Cross-tenant on purpose, like the search above.
    _bypassTenancyCheck: true,
  })) as Array<{ id: string }>;
  for (const { id } of orders) {
    try {
      // No email: the refund itself was the news.
      await transition(id, "REFUNDED", { reason: "Payment already refunded", queue: effectQueue });
    } catch (err) {
      console.error("[no-show-sweep] could not mark refunded", { orderId: id, err });
    }
  }
}
