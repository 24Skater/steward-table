import { auth } from "@/lib/auth";
import { db } from "@/lib/db";
import { refundOrder, settleRefund, staffLimit } from "@/lib/payments/staff-refund";
import { can } from "@/lib/rbac/can";
import { type NextRequest, NextResponse } from "next/server";

interface RefundBody {
  reason?: string;
  refundAll?: boolean;
  amountCents?: number;
  expectedRefundedCents?: number;
  retryRefundId?: string;
}

const error = (message: string, status: number) =>
  NextResponse.json({ error: message }, { status });

export async function POST(req: NextRequest, { params }: { params: Promise<{ orderId: string }> }) {
  const session = await auth();
  if (!session?.user?.id) return error("Unauthenticated", 401);

  const activeMembership = session.user.memberships?.find((m) => m.status === "ACTIVE");
  if (!activeMembership) return error("No active membership", 403);

  const { churchId, roles } = activeMembership;
  const { orderId } = await params;

  const canResult = await can("order.refund", { userId: session.user.id, churchId, roles });
  if (!canResult.allowed) return error("Forbidden", 403);

  const body: unknown = await req.json().catch(() => null);
  if (!body || typeof body !== "object") return error("Invalid request body", 400);
  const { reason, refundAll, amountCents, expectedRefundedCents, retryRefundId } =
    body as RefundBody;

  const order = (await (db.order.findFirst as PrismaBypass)({
    where: { id: orderId, churchId },
    select: { status: true, refunds: { select: { id: true, amount: true, status: true } } },
  })) as {
    status: string;
    refunds: Array<{ id: string; amount: number; status: string }>;
  } | null;
  if (!order) return error("Order not found", 404);

  let outcome: Awaited<ReturnType<typeof refundOrder>>;
  if (retryRefundId !== undefined) {
    if (!order.refunds.some((r) => r.id === retryRefundId)) return error("Refund not found", 404);
    // The refund being retried is already among these.
    const total = order.refunds
      .filter((r) => r.status !== "FAILED")
      .reduce((sum, r) => sum + r.amount, 0);
    const overLimit = await staffLimit({ roles, churchId }, total);
    if (overLimit) return error(overLimit, 403);
    outcome = await settleRefund(retryRefundId);
  } else {
    // REFUNDED too: an order can be marked so while some of its money is still here.
    // CANCELED only once its refund has failed: until then it is sent by itself.
    const failed = order.refunds.some((r) => r.status === "FAILED");
    if (
      !["COMPLETED", "REFUNDED"].includes(order.status) &&
      !(order.status === "CANCELED" && failed)
    ) {
      return error("Only COMPLETED orders can be refunded", 422);
    }
    if (!Number.isInteger(expectedRefundedCents)) {
      return error("Reload the page and try again.", 400);
    }
    if (!refundAll && !(Number.isInteger(amountCents) && (amountCents as number) > 0)) {
      return error("Refund amount must be positive", 400);
    }
    outcome = await refundOrder({
      orderId,
      churchId,
      roles,
      actorId: session.user.id,
      reason: reason || "Refund",
      amountCents: refundAll ? undefined : amountCents,
      expectedRefundedCents,
      recordUnpaid: true,
    });
  }

  if (!outcome.ok) return error(outcome.error, outcome.status);
  return NextResponse.json({ success: true, refundId: outcome.refundId });
}
