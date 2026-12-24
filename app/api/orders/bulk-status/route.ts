import { auth } from "@/lib/auth";
import { db } from "@/lib/db";
import { effectQueue } from "@/lib/orders/effect-queue";
import { InvalidTransitionError, OrderChangedError, transition } from "@/lib/orders/transitions";
import { closePaymentPage } from "@/lib/payments/close-payment-page";
import { refundBeforeMarking } from "@/lib/payments/refund-before-marking";
import { can, statusAction } from "@/lib/rbac/can";
import type { OrderStatus } from "@prisma/client";
import { type NextRequest, NextResponse } from "next/server";

const VALID_ORDER_STATUSES = new Set<string>([
  "DRAFT",
  "SUBMITTED",
  "CONFIRMED",
  "IN_KITCHEN",
  "READY",
  "AWAITING_PICKUP",
  "OUT_FOR_DELIVERY",
  "PICKED_UP",
  "DELIVERED",
  "SERVED",
  "COMPLETED",
  "CANCELED",
  "REFUNDED",
]);

const words = (status: string) => status.toLowerCase().replaceAll("_", " ");

export async function POST(req: NextRequest) {
  const session = await auth();
  if (!session?.user?.id) {
    return NextResponse.json({ error: "Unauthenticated" }, { status: 401 });
  }

  const body: unknown = await req.json().catch(() => null);
  if (
    !body ||
    typeof body !== "object" ||
    !("orderIds" in body) ||
    !("targetStatus" in body) ||
    !Array.isArray((body as Record<string, unknown>).orderIds) ||
    typeof (body as Record<string, unknown>).targetStatus !== "string"
  ) {
    return NextResponse.json(
      { error: "Body must include orderIds (string[]) and targetStatus (string)" },
      { status: 400 },
    );
  }

  const { orderIds, targetStatus } = body as {
    orderIds: unknown[];
    targetStatus: string;
  };

  if (!VALID_ORDER_STATUSES.has(targetStatus)) {
    return NextResponse.json({ error: "Invalid targetStatus" }, { status: 400 });
  }

  if (!Array.isArray(orderIds) || orderIds.length === 0) {
    return NextResponse.json({ error: "orderIds must be a non-empty array" }, { status: 400 });
  }

  const ids = orderIds.filter((id): id is string => typeof id === "string");
  if (ids.length === 0) {
    return NextResponse.json({ error: "orderIds must contain strings" }, { status: 400 });
  }

  // Determine which church the user is active in
  const activeMembership = session.user.memberships?.find((m) => m.status === "ACTIVE");
  if (!activeMembership) {
    return NextResponse.json({ error: "No active membership" }, { status: 403 });
  }

  const { churchId } = activeMembership;

  const action = statusAction(targetStatus);
  const actor = { userId: session.user.id, churchId, roles: activeMembership.roles };
  // Whether someone may cancel depends on each order, so that is checked one by one.
  if (action !== "order.cancel" && !(await can(action, actor)).allowed) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  // Verify all requested orders belong to this church (security check)
  const ownedOrders = (await (db.order.findMany as PrismaBypass)({
    where: {
      id: { in: ids },
      churchId,
    },
    select: { id: true, number: true, status: true, createdAt: true },
    _bypassTenancyCheck: true,
  })) as Array<{ id: string; number: number; status: OrderStatus; createdAt: Date }>;

  const owned = new Map(ownedOrders.map((o) => [o.id, o]));

  let updated = 0;
  const failures: string[] = [];

  for (const orderId of ids) {
    const order = owned.get(orderId);
    if (!order) {
      failures.push("An order was not found. Reload the page.");
      continue;
    }
    const fail = (why: string) => failures.push(`Order #${order.number}: ${why}`);
    try {
      if (action === "order.cancel") {
        const rule = await can(action, {
          ...actor,
          orderStatus: order.status,
          orderCreatedAt: order.createdAt,
        });
        if (!rule.allowed) {
          fail("your role cannot cancel it now. Ask an administrator.");
          continue;
        }
      }
      if (targetStatus === "REFUNDED") {
        const from = order.status;
        const refunded = await refundBeforeMarking({
          orderId,
          churchId,
          from,
          actorId: session.user.id,
          roles: activeMembership.roles,
        });
        if (!refunded.ok) {
          fail(refunded.error);
          continue;
        }
      }
      await transition(orderId, targetStatus as OrderStatus, {
        actorId: session.user.id,
        queue: effectQueue,
        // Who may cancel depends on the status that was checked above.
        ...(action === "order.cancel" && { onlyFrom: [order.status] }),
      });
      if (targetStatus === "CANCELED") await closePaymentPage(orderId, churchId);
      updated++;
    } catch (err) {
      // The error carries the status the order has now, which may no longer be the one read.
      if (err instanceof OrderChangedError) {
        fail(`it is now ${words(err.from)}. Reload the page and try again.`);
      } else if (err instanceof InvalidTransitionError) {
        fail(`it is ${words(err.from)}, so it cannot be changed to ${words(targetStatus)}.`);
      } else {
        console.error("[bulk-status] change failed", { orderId, err });
        fail("something went wrong. Reload the page and check it.");
      }
    }
  }

  return NextResponse.json({ updated, failed: failures.length, failures });
}
