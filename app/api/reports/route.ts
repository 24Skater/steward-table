import { auth } from "@/lib/auth";
import { db } from "@/lib/db";
import { getChannelBreakdown, getMinistryRollup } from "@/lib/fundraisers/reporting";
import { getKitchenRevenue } from "@/lib/kitchens/reporting";
import { membershipFor } from "@/lib/platform/church-access";
import { can, seesPastReports } from "@/lib/rbac/can";
import { startOfDay, startOfMonth, startOfWeek } from "@/lib/time/church-time";
import { churchZone } from "@/lib/time/church-zone";
import type { OrderStatus } from "@prisma/client";
import { type NextRequest, NextResponse } from "next/server";

// Statuses that represent a successfully fulfilled order
const COMPLETED_STATUSES: OrderStatus[] = ["PICKED_UP", "DELIVERED", "SERVED", "COMPLETED"];

type Range = "today" | "week" | "month";

function getDateRange(range: Range, zone: string | null): Date {
  const start = { today: startOfDay, week: startOfWeek, month: startOfMonth }[range];
  return start(new Date(), zone);
}

export async function GET(request: NextRequest) {
  const session = await auth();
  if (!session?.user?.id) {
    return NextResponse.json({ error: "Unauthenticated" }, { status: 401 });
  }

  const { searchParams } = request.nextUrl;
  const rawRange = searchParams.get("range") ?? "today";
  const churchId = searchParams.get("churchId");

  if (!churchId) {
    return NextResponse.json({ error: "churchId required" }, { status: 400 });
  }

  // Verify the caller has an active membership for this church
  const membership = await membershipFor(session.user.memberships, churchId, request.method);
  if (membership instanceof Response) return membership;
  if (!membership) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  const rbac = await can("report.read", {
    userId: session.user.id,
    churchId,
    roles: membership.roles,
  });
  if (!rbac.allowed) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  const range = (["today", "week", "month"].includes(rawRange) ? rawRange : "today") as Range;

  const past = seesPastReports(membership.roles);
  if (!past && range !== "today") {
    return NextResponse.json({ error: "Only today's reports are open to you." }, { status: 403 });
  }

  const zone = await churchZone(churchId);
  const rangeStart = getDateRange(range, zone);
  // Top items are for the current week, or for today where that is all there is to see.
  const itemsStart = past ? startOfWeek(new Date(), zone) : rangeStart;

  const [totalOrders, completedOrders, revenueResult, statusBreakdown, topItemsRaw] =
    await Promise.all([
      // Total orders in range
      db.order.count({
        where: { churchId, createdAt: { gte: rangeStart } },
      }),

      // Completed orders in range
      db.order.count({
        where: {
          churchId,
          createdAt: { gte: rangeStart },
          status: { in: COMPLETED_STATUSES },
        },
      }),

      // Revenue from completed orders in range (total field is in cents)
      db.order.aggregate({
        where: {
          churchId,
          createdAt: { gte: rangeStart },
          status: { in: COMPLETED_STATUSES },
        },
        _sum: { total: true },
      }),

      // Status breakdown for the selected range
      db.order.groupBy({
        by: ["status"],
        where: { churchId, createdAt: { gte: rangeStart } },
        _count: { _all: true },
        orderBy: { _count: { status: "desc" } },
      }),

      // Top items do not follow the range selector
      db.orderItem.groupBy({
        by: ["itemName"],
        where: {
          order: {
            churchId,
            createdAt: { gte: itemsStart },
          },
        },
        _sum: { quantity: true },
        orderBy: { _sum: { quantity: "desc" } },
        take: 5,
      }),
    ]);

  const revenue = revenueResult._sum.total ?? 0;
  const averageOrderValue = totalOrders > 0 ? Math.round(revenue / totalOrders) : 0;

  const [byKitchen, channelBreakdown, ministries] = await Promise.all([
    getKitchenRevenue(db, churchId, rangeStart, COMPLETED_STATUSES),
    getChannelBreakdown(db, churchId, rangeStart),
    getMinistryRollup(db, churchId, rangeStart),
  ]);

  return NextResponse.json({
    totalOrders,
    completedOrders,
    revenue,
    averageOrderValue,
    statusBreakdown: statusBreakdown.map((row) => ({
      status: row.status,
      count: row._count._all,
    })),
    topItems: topItemsRaw.map((row) => ({
      itemName: row.itemName,
      count: row._sum.quantity ?? 0,
    })),
    byKitchen,
    channelBreakdown,
    ministries,
  });
}
