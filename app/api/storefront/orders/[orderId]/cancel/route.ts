import { auth } from "@/lib/auth";
import { db } from "@/lib/db";
import { effectQueue } from "@/lib/orders/effect-queue";
import { mayActOnOrder, orderPassName } from "@/lib/orders/guest-pass";
import { InvalidTransitionError, transition } from "@/lib/orders/transitions";
import { getStripeForChurch } from "@/lib/stripe/client";
import { type NextRequest, NextResponse } from "next/server";

// Per STATE_MACHINE §8: customers can only self-cancel DRAFT or SUBMITTED orders
const CANCELABLE_STATUSES = ["DRAFT", "SUBMITTED"] as const;
type CancelableStatus = (typeof CANCELABLE_STATUSES)[number];

function isCancelable(status: string): status is CancelableStatus {
  return (CANCELABLE_STATUSES as readonly string[]).includes(status);
}

/** So that a canceled order cannot still be paid for. If it already was, the webhook refunds. */
async function closePaymentPage(orderId: string, churchId: string): Promise<void> {
  try {
    const payment = await db.payment.findFirst({
      where: { orderId, method: "STRIPE_CARD", status: { in: ["PENDING", "FAILED"] } },
      select: { metadata: true },
    });
    const sessionId = (payment?.metadata as { checkoutSessionId?: string } | null)
      ?.checkoutSessionId;
    if (!sessionId) return;
    await (await getStripeForChurch(churchId))?.checkout.sessions.expire(sessionId);
  } catch (err) {
    console.warn("[cancel] could not close the payment page", { orderId, err });
  }
}

export async function POST(req: NextRequest, { params }: { params: Promise<{ orderId: string }> }) {
  const { orderId } = await params;

  const order = (await (db.order.findUnique as PrismaBypass)({
    where: { id: orderId },
    select: {
      id: true,
      churchId: true,
      status: true,
      createdAt: true,
      customer: { select: { userId: true } },
    },
    _bypassTenancyCheck: true,
  })) as {
    id: string;
    churchId: string;
    status: string;
    createdAt: Date;
    customer: { userId: string | null };
  } | null;

  if (!order) {
    return NextResponse.json({ error: "Order not found" }, { status: 404 });
  }

  const session = await auth();
  const allowed = mayActOnOrder({
    orderId,
    pass: req.cookies.get(orderPassName(orderId))?.value,
    customerUserId: order.customer.userId,
    userId: session?.user?.id,
  });
  if (!allowed) {
    return NextResponse.json(
      {
        error:
          "This order can only be canceled from the browser that placed it. Contact the church to cancel.",
      },
      { status: 403 },
    );
  }

  if (!isCancelable(order.status)) {
    return NextResponse.json(
      { error: "Order cannot be canceled in its current state" },
      { status: 409 },
    );
  }

  // Look up the church's self-cancel window
  const settings = (await (db.churchSettings.findUnique as PrismaBypass)({
    where: { churchId: order.churchId },
    select: { customerSelfCancelWindowMinutes: true },
    _bypassTenancyCheck: true,
  })) as { customerSelfCancelWindowMinutes: number } | null;

  const windowMinutes = settings?.customerSelfCancelWindowMinutes ?? 5;
  const withinWindow = Date.now() - order.createdAt.getTime() < windowMinutes * 60 * 1000;

  if (!withinWindow) {
    return NextResponse.json({ error: "The cancellation window has passed" }, { status: 410 });
  }

  try {
    await transition(orderId, "CANCELED", {
      reason: "Customer canceled within self-cancel window",
      queue: effectQueue,
      onlyFrom: CANCELABLE_STATUSES,
    });
  } catch (err) {
    if (!(err instanceof InvalidTransitionError)) throw err;
    return NextResponse.json(
      { error: "This order is already being prepared. Contact the church to cancel." },
      { status: 409 },
    );
  }
  await closePaymentPage(orderId, order.churchId);

  return NextResponse.json({ success: true, message: "Order canceled" });
}
