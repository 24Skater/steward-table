import { db } from "@/lib/db";

export interface FailedRefund {
  /** Stripe's refund. */
  id: string;
  amount: number;
  /** Our row, which a refund sent by staff names in its metadata. */
  rowId?: string;
}

/**
 * A refund that Stripe took and could not deliver. The record stops saying the money
 * went back, and staff are told. Safe to call again.
 *
 * A payment marked refunded becomes PARTIALLY_REFUNDED, even with nothing returned, for
 * staff to send again. One still CAPTURED with no record of this refund stays so: all
 * it holds is still to be refunded.
 */
export async function recordFailedRefund(orderId: string, refund: FailedRefund): Promise<void> {
  await db.$transaction(async (tx) => {
    // The lock refunds are reserved under. NO KEY: a row that only points here may pass.
    const [order] = await tx.$queryRaw<
      { churchId: string; number: number }[]
    >`SELECT "churchId", number FROM orders WHERE id = ${orderId} FOR NO KEY UPDATE`;
    const payment = await tx.payment.findFirst({
      where: {
        orderId,
        method: { in: ["STRIPE_CARD", "STRIPE_OTHER"] },
        externalId: { not: null },
      },
      orderBy: { createdAt: "desc" },
    });
    if (!order || !payment) return;

    const rows = await tx.refund.findMany({ where: { orderId } });
    // A refund made in Stripe's dashboard is written down here without Stripe's id.
    // shortcut: several of them share one row with the summed amount, which none matches;
    // list Stripe's refunds here if churches refund in pieces there.
    const row =
      rows.find((r) => r.externalId === refund.id || r.id === refund.rowId) ??
      rows.find(
        (r) =>
          r.paymentId === payment.id &&
          r.status === "COMPLETED" &&
          !r.externalId &&
          r.amount === refund.amount,
      );
    if (row?.status === "FAILED") return;
    if (row) {
      await tx.refund.update({
        where: { id: row.id },
        data: { status: "FAILED", externalId: refund.id },
      });
    } else {
      await tx.refund.create({
        data: {
          orderId,
          paymentId: payment.id,
          amount: refund.amount,
          reason: "Refund failed at Stripe",
          status: "FAILED",
          externalId: refund.id,
        },
      });
    }

    if (row || payment.status !== "CAPTURED") {
      await tx.payment.update({
        where: { id: payment.id },
        data: { status: "PARTIALLY_REFUNDED" },
      });
    }
    const dollars = `$${(refund.amount / 100).toFixed(2)}`;
    await tx.notification.create({
      data: {
        churchId: order.churchId,
        type: "refund_failed",
        body: `Order #${order.number}: a refund of ${dollars} failed. Open the order to send it again.`,
        link: `/orders/${orderId}`,
      },
    });
  });
}
