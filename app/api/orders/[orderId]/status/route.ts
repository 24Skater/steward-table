import { auth } from "@/lib/auth";
import { db } from "@/lib/db";
import { effectQueue } from "@/lib/orders/effect-queue";
import { InvalidTransitionError, transition } from "@/lib/orders/transitions";
import { closePaymentPage } from "@/lib/payments/close-payment-page";
import { refundBeforeMarking } from "@/lib/payments/refund-before-marking";
import { membershipFor } from "@/lib/platform/church-access";
import { can, statusAction } from "@/lib/rbac/can";
import type { OrderStatus } from "@prisma/client";
import { type NextRequest, NextResponse } from "next/server";

async function handleStatusChange(
  req: NextRequest,
  orderId: string,
  targetStatus: string,
): Promise<NextResponse> {
  const session = await auth();
  if (!session?.user?.id) {
    return NextResponse.json({ error: "Unauthenticated" }, { status: 401 });
  }

  const order = (await (db.order.findUnique as PrismaBypass)({
    where: { id: orderId },
    select: { id: true, churchId: true, status: true, createdAt: true },
    _bypassTenancyCheck: true,
  })) as { id: string; churchId: string; status: OrderStatus; createdAt: Date } | null;

  if (!order) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }

  const membership = await membershipFor(session.user.memberships, order.churchId, req.method);
  if (membership instanceof Response) return membership;
  if (!membership) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  // Canceling and refunding have their own rules, stricter than other changes.
  const action = statusAction(targetStatus);
  const result = await can(action, {
    userId: session.user.id,
    churchId: order.churchId,
    roles: membership.roles,
    orderStatus: order.status,
    orderCreatedAt: order.createdAt,
  });
  if (!result.allowed) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  try {
    if (targetStatus === "REFUNDED") {
      const refunded = await refundBeforeMarking({
        orderId,
        churchId: order.churchId,
        from: order.status,
        actorId: session.user.id,
        roles: membership.roles,
      });
      if (!refunded.ok) {
        return NextResponse.json({ error: refunded.error }, { status: refunded.status });
      }
    }

    await transition(orderId, targetStatus as OrderStatus, {
      actorId: session.user.id,
      queue: effectQueue,
      // Who may cancel depends on the status that was checked above.
      ...(targetStatus === "CANCELED" && { onlyFrom: [order.status] }),
    });

    if (targetStatus === "CANCELED") await closePaymentPage(orderId, order.churchId);

    // Auto-advance terminal pickup/delivery states to COMPLETED
    const AUTO_COMPLETE: ReadonlySet<string> = new Set(["PICKED_UP", "DELIVERED", "SERVED"]);
    if (AUTO_COMPLETE.has(targetStatus)) {
      await transition(orderId, "COMPLETED", { queue: effectQueue });
    }

    return NextResponse.json({ success: true });
  } catch (err) {
    if (err instanceof InvalidTransitionError) {
      return NextResponse.json({ error: err.message }, { status: 422 });
    }
    if (err instanceof Error && err.message.includes("Invalid")) {
      return NextResponse.json({ error: err.message }, { status: 422 });
    }
    return NextResponse.json({ error: "Internal server error" }, { status: 500 });
  }
}

export async function POST(req: NextRequest, { params }: { params: Promise<{ orderId: string }> }) {
  const { orderId } = await params;
  const formData = await req.formData().catch(() => null);
  const targetStatus = formData?.get("status");
  if (typeof targetStatus !== "string") {
    return NextResponse.json({ error: "Missing status" }, { status: 400 });
  }
  const response = await handleStatusChange(req, orderId, targetStatus);
  if (response.status === 200) {
    return new NextResponse(null, {
      status: 303,
      headers: { Location: "/deliveries" },
    });
  }
  return response;
}

export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ orderId: string }> },
) {
  const { orderId } = await params;

  const body: unknown = await req.json().catch(() => null);
  if (
    !body ||
    typeof body !== "object" ||
    !("status" in body) ||
    typeof (body as Record<string, unknown>).status !== "string"
  ) {
    return NextResponse.json({ error: "Missing status" }, { status: 400 });
  }

  const targetStatus = (body as { status: string }).status;
  return handleStatusChange(req, orderId, targetStatus);
}
