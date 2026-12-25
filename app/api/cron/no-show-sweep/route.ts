import { db } from "@/lib/db";
import { effectQueue, quietQueue } from "@/lib/orders/effect-queue";
import { InvalidTransitionError, transition } from "@/lib/orders/transitions";
import { retryRefunds } from "@/lib/payments/retry-refunds";
import { type NextRequest, NextResponse } from "next/server";

// A request that failed half way is asked for again within minutes, if at all.
const HALF_PLACED_HOURS = 1;

/**
 * Cancels orders saved and never sent on, which would otherwise hold their pickup time
 * for good. Card drafts stop holding one by themselves.
 */
async function cancelHalfPlaced(now: number): Promise<number> {
  const drafts = (await (db.order.findMany as PrismaBypass)({
    where: {
      status: "DRAFT",
      createdAt: { lt: new Date(now - HALF_PLACED_HOURS * 60 * 60 * 1000) },
      payments: { none: { OR: [{ method: "STRIPE_CARD" }, { status: "CAPTURED" }] } },
    },
    select: { id: true },
    take: 100,
    // Cross-tenant on purpose: the sweep serves every church and returns only counts.
    _bypassTenancyCheck: true,
  })) as Array<{ id: string }>;
  let canceled = 0;
  for (const { id } of drafts) {
    try {
      await transition(id, "CANCELED", {
        reason: "No-show sweep: the order was never placed",
        onlyFrom: ["DRAFT"],
        // These guests were never told of the order, so hear nothing of its end.
        queue: quietQueue,
      });
      canceled++;
    } catch (err) {
      // Placed since the list was read: nothing to cancel.
      if (!(err instanceof InvalidTransitionError)) {
        console.error("[no-show-sweep] could not cancel", { orderId: id, err });
      }
    }
  }
  return canceled;
}

// Canceling refunds the customer: an order left this long may well have been collected.
const NO_SHOW_SWEEP_MAX_WAIT_DAYS = 7;

function isUnauthorized(req: NextRequest): boolean {
  const secret = process.env.CRON_SECRET;
  if (!secret) return true; // nobody may call a sweep with no secret set
  const authHeader = req.headers.get("authorization");
  return authHeader !== `Bearer ${secret}`;
}

export async function GET(req: NextRequest) {
  if (isUnauthorized(req)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  // Load per-church no-show timeout settings
  const settings = (await (db.churchSettings.findMany as PrismaBypass)({
    where: { noShowTimeoutHours: { gt: 0 } },
    select: { churchId: true, noShowTimeoutHours: true },
    _bypassTenancyCheck: true,
  })) as Array<{ churchId: string; noShowTimeoutHours: number }>;

  const now = Date.now();
  const oldest = new Date(now - NO_SHOW_SWEEP_MAX_WAIT_DAYS * 24 * 60 * 60 * 1000);
  let swept = 0;
  let skipped = 0;
  let errors = 0;

  await Promise.allSettled(
    settings.map(async ({ churchId, noShowTimeoutHours }) => {
      const cutoff = new Date(now - noShowTimeoutHours * 60 * 60 * 1000);

      const staleOrders = (await (db.order.findMany as PrismaBypass)({
        where: {
          churchId,
          status: "AWAITING_PICKUP",
          OR: [{ scheduledFor: { lt: cutoff } }, { scheduledFor: null, updatedAt: { lt: cutoff } }],
        },
        select: { id: true, scheduledFor: true, updatedAt: true },
        _bypassTenancyCheck: true,
      })) as Array<{ id: string; scheduledFor: Date | null; updatedAt: Date }>;

      const due = staleOrders.filter((o) => (o.scheduledFor ?? o.updatedAt) >= oldest);
      skipped += staleOrders.length - due.length;

      await Promise.allSettled(
        due.map(async (order) => {
          try {
            await transition(order.id, "CANCELED", {
              reason: "No-show sweep: order exceeded pickup timeout",
              queue: effectQueue,
            });
            swept++;
          } catch (err) {
            // Collected or closed since the list was read: nothing to sweep.
            if (!(err instanceof InvalidTransitionError)) errors++;
          }
        }),
      );
    }),
  );

  if (skipped > 0) {
    console.warn(
      `[no-show-sweep] left ${skipped} order(s) waiting more than ${NO_SHOW_SWEEP_MAX_WAIT_DAYS} days; close them by hand`,
    );
  }

  const halfPlaced = await cancelHalfPlaced(now);

  return NextResponse.json({ swept, skipped, errors, halfPlaced, ...(await retryRefunds()) });
}
