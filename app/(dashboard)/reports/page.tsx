import { TopBar } from "@/components/layout/top-bar";
import { ReportsPage } from "@/components/reports";
import type { ReportsData } from "@/components/reports";
import { auth } from "@/lib/auth";
import { db } from "@/lib/db";
import { getChannelBreakdown, getMinistryRollup } from "@/lib/fundraisers/reporting";
import { getKitchenRevenue } from "@/lib/kitchens/reporting";
import { seesPastReports } from "@/lib/rbac/can";
import { STAFF_UP } from "@/lib/rbac/nav";
import { startOfDay, startOfWeek } from "@/lib/time/church-time";
import { churchZone } from "@/lib/time/church-zone";
import type { OrderStatus } from "@prisma/client";
import { redirect } from "next/navigation";

const COMPLETED_STATUSES: OrderStatus[] = ["PICKED_UP", "DELIVERED", "SERVED", "COMPLETED"];

export default async function ReportsPageRoute() {
  const session = await auth();
  if (!session?.user?.id) {
    redirect("/auth/sign-in");
  }

  const activeMembership = session.user.memberships?.find((m) => m.status === "ACTIVE");
  if (!activeMembership) {
    redirect("/auth/sign-in");
  }

  const { churchId } = activeMembership;

  // Date boundaries, at the church's midnight
  const zone = await churchZone(churchId);
  const startOfToday = startOfDay(new Date(), zone);
  const past = seesPastReports(activeMembership.roles);
  const itemsStart = past ? startOfWeek(new Date(), zone) : startOfToday;

  const [totalOrders, completedOrders, revenueResult, statusBreakdown, topItemsRaw] =
    await Promise.all([
      db.order.count({
        where: { churchId, createdAt: { gte: startOfToday } },
      }),

      db.order.count({
        where: {
          churchId,
          createdAt: { gte: startOfToday },
          status: { in: COMPLETED_STATUSES },
        },
      }),

      db.order.aggregate({
        where: {
          churchId,
          createdAt: { gte: startOfToday },
          status: { in: COMPLETED_STATUSES },
        },
        _sum: { total: true },
      }),

      db.order.groupBy({
        by: ["status"],
        where: { churchId, createdAt: { gte: startOfToday } },
        _count: { _all: true },
        orderBy: { _count: { status: "desc" } },
      }),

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

  const [byKitchen, channelBreakdown, ministries] = await Promise.all([
    getKitchenRevenue(db, churchId, startOfToday, COMPLETED_STATUSES),
    getChannelBreakdown(db, churchId, startOfToday),
    getMinistryRollup(db, churchId, startOfToday),
  ]);

  const initialData: ReportsData = {
    totalOrders,
    completedOrders,
    revenue,
    averageOrderValue: totalOrders > 0 ? Math.round(revenue / totalOrders) : 0,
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
  };

  return (
    <div className="flex flex-col h-full">
      <TopBar title="Reports" />
      <ReportsPage
        initialData={initialData}
        churchId={churchId}
        todayOnly={!past}
        canExport={activeMembership.roles.some((role) => STAFF_UP.includes(role))}
      />
    </div>
  );
}
