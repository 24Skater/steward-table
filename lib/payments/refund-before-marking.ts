import { isValidTransition } from "@/lib/orders/transitions";
import { type RefundOutcome, type RefundRequest, refundOrder } from "@/lib/payments/staff-refund";
import type { OrderStatus } from "@prisma/client";

/**
 * For the routes that set an order to REFUNDED by its status: the money goes back first,
 * under the same rules as a refund, so an order never says refunded when Stripe refused.
 */
export async function refundBeforeMarking({
  from,
  ...request
}: Omit<RefundRequest, "reason"> & { from: OrderStatus }): Promise<RefundOutcome> {
  if (from === "REFUNDED" || !isValidTransition(from, "REFUNDED")) {
    // Nothing to do, or the status change below says why not.
    return { ok: true, refundId: null };
  }
  return refundOrder({ ...request, reason: "Marked refunded" });
}
