import { db } from "@/lib/db";
import { effectQueue } from "@/lib/orders/effect-queue";
import { InvalidTransitionError, transition } from "@/lib/orders/transitions";
import { recordFailedRefund } from "@/lib/payments/failed-refund";
import { refundCapturedPayment } from "@/lib/payments/stripe-refund";
import { getStripeForChurch, getStripeWebhookSecret } from "@/lib/stripe/client";
import type { OrderStatus } from "@prisma/client";
import { type NextRequest, NextResponse } from "next/server";
import type Stripe from "stripe";

export async function POST(req: NextRequest) {
  const body = await req.text();
  const sig = req.headers.get("stripe-signature");

  if (!sig) {
    return NextResponse.json({ error: "Missing stripe-signature header" }, { status: 400 });
  }

  // The churchId comes from the Stripe session metadata, so we need to parse
  // the payload first (unverified) to find the right webhook secret.
  let rawEvent: { type: string; data: { object: Record<string, unknown> } };
  try {
    rawEvent = JSON.parse(body) as typeof rawEvent;
  } catch {
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }

  const session = rawEvent.data.object as {
    metadata?: { orderId?: string; churchId?: string };
    payment_intent?: string;
    amount_total?: number;
    currency?: string;
  };

  // A refund carries no order of ours, only the payment it returns. Like the metadata,
  // this is unverified and only chooses the secret to verify with.
  const { churchId, orderId } = REFUND_EVENTS.has(rawEvent.type)
    ? await orderOfPayment(session.payment_intent)
    : (session.metadata ?? {});

  if (!churchId || !orderId) {
    // Not a Steward Table event — ignore silently
    return NextResponse.json({ received: true });
  }

  // Verify signature using the church's per-endpoint webhook secret
  const webhookSecret = await getStripeWebhookSecret(churchId);
  if (!webhookSecret) {
    return NextResponse.json({ error: "Webhook secret not configured" }, { status: 422 });
  }

  const stripe = await getStripeForChurch(churchId);
  if (!stripe) {
    return NextResponse.json({ error: "Stripe not configured" }, { status: 422 });
  }

  let event: Stripe.Event;
  try {
    event = stripe.webhooks.constructEvent(body, sig, webhookSecret);
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : "Webhook verification failed";
    return NextResponse.json({ error: message }, { status: 400 });
  }

  // The signature proves which church sent this, not that the order is theirs.
  const ownOrder = await db.order.findFirst({
    where: { id: orderId, churchId },
    select: { id: true },
  });
  if (!ownOrder) {
    return NextResponse.json({ received: true });
  }

  try {
    switch (event.type) {
      case "checkout.session.completed":
        await handleCheckoutCompleted(event.data.object as Stripe.Checkout.Session, orderId);
        break;

      case "checkout.session.expired":
        await handleCheckoutExpired(orderId);
        break;

      case "payment_intent.payment_failed":
        await handlePaymentFailed(event.data.object as Stripe.PaymentIntent, orderId);
        break;

      case "charge.refund.updated":
      case "refund.failed":
        await handleRefundEvent(event.data.object as Stripe.Refund, orderId);
        break;

      default:
        // Unhandled event type — log to webhook_events for audit
        break;
    }
  } catch (err) {
    console.error("[stripe-webhook] handler error", { eventType: event.type, orderId, err });
    return NextResponse.json({ error: "Handler error" }, { status: 500 });
  }

  // Persist webhook event for audit log
  await (db.webhookEvent.create as PrismaBypass)({
    data: {
      churchId,
      provider: "stripe",
      eventId: event.id,
      eventType: event.type,
      payload: event as unknown as Record<string, unknown>,
      signatureValid: true,
      processedAt: new Date(),
    },
    _bypassTenancyCheck: true,
  }).catch(() => null);

  return NextResponse.json({ received: true });
}

const REFUND_EVENTS = new Set(["charge.refund.updated", "refund.failed"]);

async function orderOfPayment(intent: unknown): Promise<{ orderId?: string; churchId?: string }> {
  if (typeof intent !== "string") return {};
  const payment = await db.payment.findFirst({
    where: { externalId: intent, method: { in: ["STRIPE_CARD", "STRIPE_OTHER"] } },
    select: { orderId: true, order: { select: { churchId: true } } },
  });
  return payment ? { orderId: payment.orderId, churchId: payment.order.churchId } : {};
}

async function handleRefundEvent(refund: Stripe.Refund, orderId: string): Promise<void> {
  if (refund.status !== "failed" && refund.status !== "canceled") return;
  await recordFailedRefund(orderId, {
    id: refund.id,
    amount: refund.amount,
    rowId: refund.metadata?.refundId,
  });
}

async function handleCheckoutCompleted(
  session: Stripe.Checkout.Session,
  orderId: string,
): Promise<void> {
  // A payment that settles later: nothing has been paid yet.
  if (session.payment_status === "unpaid") return;

  // FAILED too: a card can be declined and then go through on the same payment page.
  await db.payment.updateMany({
    where: { orderId, method: "STRIPE_CARD", status: { in: ["PENDING", "FAILED"] } },
    data: {
      status: "CAPTURED",
      externalId: session.payment_intent as string | null,
      amount: session.amount_total ?? 0,
      currency: session.currency?.toUpperCase() ?? "USD",
    },
  });

  // For Stripe orders: payment capture = automatic confirmation
  await confirmPaidOrder(orderId);

  // Read after the capture is saved: a cancel that commits later sees it and refunds.
  if ((await statusOf(orderId)) === "CANCELED") {
    await refundCapturedPayment(orderId);
  }
}

async function statusOf(orderId: string): Promise<OrderStatus | undefined> {
  const order = (await (db.order.findUnique as PrismaBypass)({
    where: { id: orderId },
    select: { status: true },
    // Safe to bypass: the order id comes from a Stripe event whose signature
    // has already been verified, and an order id is globally unique. No
    // church is signed in here to scope by — a webhook has no session.
    _bypassTenancyCheck: true,
  })) as { status: OrderStatus } | null;
  return order?.status;
}

async function confirmPaidOrder(orderId: string): Promise<void> {
  const status = await statusOf(orderId);
  if (status !== "DRAFT" && status !== "SUBMITTED") return;
  const opts = { reason: "Payment captured via Stripe", queue: effectQueue };
  try {
    if (status === "DRAFT") await transition(orderId, "SUBMITTED", opts);
    await transition(orderId, "CONFIRMED", opts);
  } catch (err) {
    // Canceled, or confirmed by another copy of this event, while we were at it.
    if (!(err instanceof InvalidTransitionError)) throw err;
  }
}

async function handleCheckoutExpired(orderId: string): Promise<void> {
  const order = (await (db.order.findUnique as PrismaBypass)({
    where: { id: orderId },
    select: { id: true, status: true },
    // Safe to bypass: the order id comes from a Stripe event whose signature
    // has already been verified, and an order id is globally unique. No
    // church is signed in here to scope by — a webhook has no session.
    _bypassTenancyCheck: true,
  })) as { id: string; status: string } | null;

  if (!order || order.status !== "DRAFT") return;

  await transition(orderId, "CANCELED", {
    reason: "Stripe checkout session expired",
    queue: effectQueue,
    onlyFrom: ["DRAFT"],
  }).catch(() => null);
}

async function handlePaymentFailed(
  _paymentIntent: Stripe.PaymentIntent,
  orderId: string,
): Promise<void> {
  const order = (await (db.order.findUnique as PrismaBypass)({
    where: { id: orderId },
    select: { id: true, status: true },
    // Safe to bypass: the order id comes from a Stripe event whose signature
    // has already been verified, and an order id is globally unique. No
    // church is signed in here to scope by — a webhook has no session.
    _bypassTenancyCheck: true,
  })) as { id: string; status: string } | null;

  if (!order || order.status !== "DRAFT") return;

  // Leave the order in DRAFT — the customer can retry via a new Stripe session.
  // Update the payment record status.
  await db.payment.updateMany({
    where: { orderId, status: "PENDING" },
    data: { status: "FAILED" },
  });
}
