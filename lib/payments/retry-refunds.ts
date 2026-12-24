import { db } from "@/lib/db";
import { settleRefund } from "@/lib/payments/staff-refund";
import { refundCapturedPayment } from "@/lib/payments/stripe-refund";

// Stripe repeats its first answer for a key, errors included, for a day or more.
const RETRY_DAYS = 7;
// The first refund of an order canceled a moment ago may still be under way.
const SETTLE_MS = 5 * 60 * 1000;
const PER_RUN = 25;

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
          createdAt: {
            gte: new Date(now - RETRY_DAYS * 24 * 60 * 60 * 1000),
            lt: new Date(now - SETTLE_MS),
          },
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
  const pending = await db.refund.findMany({
    where: {
      status: "PENDING",
      createdAt: {
        gte: new Date(now - RETRY_DAYS * 24 * 60 * 60 * 1000),
        lt: new Date(now - SETTLE_MS),
      },
    },
    select: { id: true },
    take: PER_RUN,
  });
  for (const { id } of pending) {
    try {
      const outcome = await settleRefund(id);
      if (outcome.ok) refunded++;
      else refundsFailed++;
    } catch (err) {
      refundsFailed++;
      console.error("[no-show-sweep] refund failed", { refundId: id, err });
    }
  }
  return { refunded, refundsFailed };
}
