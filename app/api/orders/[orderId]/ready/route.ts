import { auth } from "@/lib/auth";
import { db } from "@/lib/db";
import { effectQueue } from "@/lib/orders/effect-queue";
import { transition } from "@/lib/orders/transitions";
import { membershipFor } from "@/lib/platform/church-access";
import { can } from "@/lib/rbac/can";
import { type NextRequest, NextResponse } from "next/server";

export async function POST(req: NextRequest, { params }: { params: Promise<{ orderId: string }> }) {
  const session = await auth();
  if (!session?.user?.id) {
    return NextResponse.json({ error: "Unauthenticated" }, { status: 401 });
  }

  const { orderId } = await params;

  // Fetch order to get churchId and fulfillment for auto-advance
  const order = await db.order.findUnique({
    where: { id: orderId },
    select: { id: true, churchId: true, status: true, fulfillment: true },
    // @ts-expect-error bypass tenancy for system read
    _bypassTenancyCheck: true,
  });

  if (!order) {
    return NextResponse.json({ error: "Order not found" }, { status: 404 });
  }

  // Get caller's roles for this church
  const membership = await membershipFor(session.user.memberships, order.churchId, req.method);
  if (membership instanceof Response) return membership;

  if (!membership) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  const permitted = await can("order.kitchen", {
    userId: session.user.id,
    churchId: order.churchId,
    roles: membership.roles,
  });

  if (!permitted.allowed) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  try {
    await transition(orderId, "READY", { actorId: session.user.id, queue: effectQueue });

    // Auto-advance based on fulfillment type
    if (order.fulfillment === "PICKUP") {
      // PICKUP: auto-advance to AWAITING_PICKUP so the "ready for pickup" notification fires
      await transition(orderId, "AWAITING_PICKUP", { queue: effectQueue });
    }

    return NextResponse.json({ success: true });
  } catch (err) {
    if (err instanceof Error && err.message.includes("Invalid order transition")) {
      return NextResponse.json({ error: err.message }, { status: 422 });
    }
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}
