import { TopBar } from "@/components/layout/top-bar";
import { OrdersPage } from "@/components/orders";
import type { DriverOption, OrderRowData } from "@/components/orders";
import { auth } from "@/lib/auth";
import { db } from "@/lib/db";
import { contactFor } from "@/lib/orders/order-contact";
import { mayHandleCustomers } from "@/lib/rbac/customer-details";
import { startOfDay } from "@/lib/time/church-time";
import { churchZone } from "@/lib/time/church-zone";
import { redirect } from "next/navigation";

export type DateRange = "today" | "week" | "month" | "all" | "scheduled";

const VALID_RANGES = new Set<string>(["today", "week", "month", "all", "scheduled"]);

/** Days start at the church's midnight. */
function getRangeStart(range: DateRange, zone: string | null): Date | undefined {
  const daysBack = { today: 0, week: 7, month: 30, all: null, scheduled: null }[range];
  return daysBack === null ? undefined : startOfDay(new Date(), zone, -daysBack);
}

interface OrdersPageRouteProps {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}

export default async function OrdersPageRoute({ searchParams }: OrdersPageRouteProps) {
  const session = await auth();
  if (!session?.user?.id) {
    redirect("/auth/sign-in");
  }

  const activeMembership = session.user.memberships?.find((m) => m.status === "ACTIVE");
  if (!activeMembership) {
    redirect("/auth/sign-in");
  }
  if (!(await mayHandleCustomers(session.user.id, activeMembership))) {
    // Never "/": it leads to sign-in, which sends somebody signed in back here.
    const { roles } = activeMembership;
    redirect(roles.includes("COOK") ? "/kitchen" : roles.includes("DRIVER") ? "/d" : "/reports");
  }

  const { churchId } = activeMembership;

  const resolvedParams = await searchParams;
  const rawRange = resolvedParams.range;
  const rangeParam =
    typeof rawRange === "string" && VALID_RANGES.has(rawRange) ? (rawRange as DateRange) : "today";

  const timeZone = await churchZone(churchId);
  const rangeStart = getRangeStart(rangeParam, timeZone);

  const now = new Date();

  const [raw, driverMemberships] = await Promise.all([
    db.order.findMany({
      where: {
        churchId,
        ...(rangeParam === "scheduled"
          ? { scheduledFor: { not: null, gte: now } }
          : rangeStart
            ? { createdAt: { gte: rangeStart } }
            : {}),
      },
      orderBy: rangeParam === "scheduled" ? { scheduledFor: "asc" } : { createdAt: "desc" },
      take: 500,
      select: {
        id: true,
        number: true,
        status: true,
        fulfillment: true,
        createdAt: true,
        scheduledFor: true,
        total: true,
        customer: {
          select: { name: true },
        },
        payments: { select: { metadata: true } },
        _count: {
          select: { items: true },
        },
        deliveryInfo: {
          select: {
            driverId: true,
            driver: { select: { id: true, name: true } },
          },
        },
      },
    }),
    // Fetch active DRIVER members for the assignment dropdown
    (db.membership.findMany as PrismaBypass)({
      where: {
        churchId,
        status: "ACTIVE",
        roles: { has: "DRIVER" },
      },
      select: {
        userId: true,
        user: { select: { name: true } },
      },
      _bypassTenancyCheck: true,
    }) as Promise<Array<{ userId: string; user: { name: string | null } }>>,
  ]);

  const drivers: DriverOption[] = driverMemberships.map((m) => ({
    id: m.userId,
    name: m.user.name ?? "Driver",
  }));

  // Dates arrive as Date objects from Prisma; pass as-is (serialized by Next.js)
  const orders: OrderRowData[] = raw.map((o: (typeof raw)[number]) => ({
    id: o.id,
    number: o.number,
    status: o.status,
    fulfillment: o.fulfillment,
    createdAt: o.createdAt,
    scheduledFor: o.scheduledFor,
    total: o.total,
    customer: {
      name: contactFor(o.customer, o.payments).name,
      storedName: o.customer.name,
    },
    _count: { items: o._count.items },
    deliveryInfo: o.deliveryInfo
      ? {
          driverId: o.deliveryInfo.driverId,
          driverName: o.deliveryInfo.driver?.name ?? null,
        }
      : null,
  }));

  return (
    <div className="flex flex-col h-full">
      <TopBar title="Orders" />
      <OrdersPage
        orders={orders}
        churchId={churchId}
        range={rangeParam}
        drivers={drivers}
        timeZone={timeZone}
      />
    </div>
  );
}
