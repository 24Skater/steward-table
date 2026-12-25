import { db } from "@/lib/db";
import { PAYMENT_PAGE_MINUTES } from "@/lib/orders/pickup-time";
import { addressFor } from "@/lib/platform/church-host";
import type Stripe from "stripe";

interface PageFor {
  orderId: string;
  churchId: string;
  churchSlug: string;
  email?: string | null;
}

async function orderToPay(orderId: string, churchId: string) {
  return db.order.findFirstOrThrow({
    where: { id: orderId, churchId },
    select: {
      currency: true,
      createdAt: true,
      subtotal: true,
      tip: true,
      total: true,
      items: {
        select: { itemName: true, unitPrice: true, quantity: true },
        orderBy: { id: "asc" },
      },
      payments: { select: { metadata: true } },
    },
  });
}

/**
 * The Stripe page for a saved order. Built from the order alone and keyed by it, so
 * that a repeated request gets the same page back and not a second one to pay.
 */
export async function openPaymentPage(
  stripe: Stripe,
  { orderId, churchId, churchSlug, email }: PageFor,
): Promise<Stripe.Checkout.Session> {
  const order = await orderToPay(orderId, churchId);
  const line = (name: string, unitAmount: number, quantity = 1) => ({
    price_data: {
      currency: order.currency.toLowerCase(),
      product_data: { name },
      unit_amount: unitAmount,
    },
    quantity,
  });
  const lineItems = order.items.map((i) => line(i.itemName, i.unitPrice, i.quantity));
  const deliveryFee = order.total - order.subtotal - order.tip;
  if (deliveryFee > 0) lineItems.push(line("Delivery fee", deliveryFee));
  if (order.tip > 0) lineItems.push(line("Tip", order.tip));

  const baseUrl = addressFor(churchSlug, process.env.NEXTAUTH_URL ?? "");
  const session = await stripe.checkout.sessions.create(
    {
      mode: "payment",
      payment_method_types: ["card"],
      // From the order's own time, so that a repeated request asks for the same page.
      expires_at: Math.floor(order.createdAt.getTime() / 1000) + PAYMENT_PAGE_MINUTES * 60,
      line_items: lineItems,
      metadata: { orderId, churchId },
      ...(email?.trim() ? { customer_email: email.trim() } : {}),
      success_url: `${baseUrl}/${churchSlug}/checkout/success?session_id={CHECKOUT_SESSION_ID}&orderId=${orderId}`,
      cancel_url: `${baseUrl}/${churchSlug}/checkout/cancel?orderId=${orderId}`,
    },
    { idempotencyKey: `checkout-${orderId}` },
  );

  // Kept so that canceling the order can close this payment page.
  const contact = (order.payments[0]?.metadata ?? {}) as Record<string, unknown>;
  await db.payment.updateMany({
    where: { orderId },
    data: { metadata: { ...contact, checkoutSessionId: session.id } as object },
  });
  return session;
}
