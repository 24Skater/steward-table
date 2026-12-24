import { db } from "@/lib/db";
import { getStripeForChurch } from "@/lib/stripe/client";

/** So that a canceled order cannot still be paid for. If it already was, the webhook refunds. */
export async function closePaymentPage(orderId: string, churchId: string): Promise<void> {
  try {
    const payment = await db.payment.findFirst({
      where: { orderId, method: "STRIPE_CARD", status: { in: ["PENDING", "FAILED"] } },
      select: { metadata: true },
    });
    const sessionId = (payment?.metadata as { checkoutSessionId?: string } | null)
      ?.checkoutSessionId;
    if (!sessionId) return;
    const stripe = await getStripeForChurch(churchId);
    // Somebody is waiting for this answer, and the webhook covers a page left open.
    await stripe?.checkout.sessions.expire(sessionId, {}, { timeout: 5000, maxNetworkRetries: 0 });
  } catch (err) {
    console.warn("[cancel] could not close the payment page", { orderId, err });
  }
}
