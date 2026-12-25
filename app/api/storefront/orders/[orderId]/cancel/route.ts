import { auth } from "@/lib/auth";
import { db } from "@/lib/db";
import { mayMessageGuest } from "@/lib/notifications/guest-limits";
import { effectQueue, quietQueue } from "@/lib/orders/effect-queue";
import { mayActOnOrder, orderPassName } from "@/lib/orders/guest-pass";
import { contactOf } from "@/lib/orders/order-contact";
import { InvalidTransitionError, transition } from "@/lib/orders/transitions";
import { closePaymentPage } from "@/lib/payments/close-payment-page";
import type { Prisma } from "@prisma/client";
import { type NextRequest, NextResponse } from "next/server";

// Per STATE_MACHINE §8: customers can only self-cancel DRAFT or SUBMITTED orders
const CANCELABLE_STATUSES = ["DRAFT", "SUBMITTED"] as const;
type CancelableStatus = (typeof CANCELABLE_STATUSES)[number];

function isCancelable(status: string): status is CancelableStatus {
  return (CANCELABLE_STATUSES as readonly string[]).includes(status);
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
      customer: { select: { userId: true, email: true, phone: true } },
      payments: { select: { metadata: true } },
    },
    _bypassTenancyCheck: true,
  })) as {
    id: string;
    churchId: string;
    status: string;
    createdAt: Date;
    customer: { userId: string | null; email: string | null; phone: string | null };
    payments: { metadata: Prisma.JsonValue }[];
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

  // A cancel sends mail too, so it is limited like the order that preceded it.
  const loud = await mayMessageGuest(req.headers, order.churchId, {
    email: contactOf(order.payments).contactEmail ?? order.customer.email,
    phone: contactOf(order.payments).contactPhone ?? order.customer.phone,
  });
  try {
    await transition(orderId, "CANCELED", {
      reason: "Customer canceled within self-cancel window",
      queue: loud ? effectQueue : quietQueue,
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
