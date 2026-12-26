import { auth } from "@/lib/auth";
import type { SessionMembership } from "@/lib/auth/types";
import { db } from "@/lib/db";
import { contactFor } from "@/lib/orders/order-contact";
import { can } from "@/lib/rbac/can";
import { mayHandleCustomers } from "@/lib/rbac/customer-details";
import { churchDay, startOfDay, startOfMonth, wallTime } from "@/lib/time/church-time";
import { churchZone } from "@/lib/time/church-zone";
import { OrderStatus, type Prisma } from "@prisma/client";
import type { NextRequest } from "next/server";

const two = (n: number) => String(n).padStart(2, "0");

export async function GET(req: NextRequest) {
  const session = await auth();
  if (!session?.user?.id) {
    return new Response("Unauthorized", { status: 401 });
  }

  const membership = session.user.memberships?.find(
    (m: SessionMembership) => m.status === "ACTIVE",
  );
  if (!membership) {
    return new Response("Forbidden", { status: 403 });
  }

  const rbac = await can("report.read", {
    userId: session.user.id,
    churchId: membership.churchId,
    roles: membership.roles,
  });
  // The file has a row per customer, which viewers' reports never do.
  if (!rbac.allowed || !(await mayHandleCustomers(session.user.id, membership))) {
    return new Response("Forbidden", { status: 403 });
  }

  const { churchId } = membership;
  const range = req.nextUrl.searchParams.get("range") ?? "month";
  const statusFilter = req.nextUrl.searchParams.get("status");
  if (statusFilter && !Object.hasOwn(OrderStatus, statusFilter)) {
    return new Response("Unknown order status", { status: 400 });
  }

  // Days and times are the church's own.
  const zone = await churchZone(churchId);
  const now = new Date();
  const starts = {
    today: () => startOfDay(now, zone),
    week: () => startOfDay(now, zone, -7),
    month: () => startOfMonth(now, zone),
  };
  // Any other range, "all" included, has no start.
  const since = Object.hasOwn(starts, range) ? starts[range as keyof typeof starts]() : undefined;
  const stamp = (at: Date) => `${wallTime(at, zone).replace("T", " ")}:${two(at.getUTCSeconds())}`;

  const where: Prisma.OrderWhereInput = {
    churchId,
    ...(since ? { createdAt: { gte: since } } : {}),
    ...(statusFilter ? { status: statusFilter as OrderStatus } : {}),
  };

  const orders = await db.order.findMany({
    where,
    include: {
      customer: { select: { name: true, phone: true, email: true } },
      payments: { select: { metadata: true } },
      items: {
        select: {
          quantity: true,
          itemName: true,
        },
      },
    },
    orderBy: { createdAt: "desc" },
    take: 10_000, // cap to avoid memory issues
  });

  // Build CSV
  const rows: string[] = [];

  // Header row — columns match the export spec
  rows.push(
    [
      "Order #",
      "Status",
      "Customer Name",
      "Customer Email",
      "Customer Phone",
      "Fulfillment",
      "Items",
      "Total ($)",
      "Created At",
      "Scheduled For",
    ]
      .map(csvEscape)
      .join(","),
  );

  for (const order of orders) {
    const itemSummary = order.items.map((item) => `${item.quantity}x ${item.itemName}`).join("; ");

    // total is stored in cents
    const totalUsd = (order.total / 100).toFixed(2);

    const contact = contactFor(order.customer, order.payments);

    rows.push(
      [
        order.number.toString(),
        order.status,
        contact.name,
        contact.email ?? "",
        contact.phone ?? "",
        order.fulfillment,
        itemSummary,
        totalUsd,
        stamp(order.createdAt),
        order.scheduledFor ? stamp(order.scheduledFor) : "",
      ]
        .map(csvEscape)
        .join(","),
    );
  }

  const csv = rows.join("\r\n");
  const filename = `orders-${churchDay(now, zone)}.csv`;

  return new Response(csv, {
    headers: {
      "Content-Type": "text/csv; charset=utf-8",
      "Content-Disposition": `attachment; filename="${filename}"`,
      "Cache-Control": "no-store",
    },
  });
}

function csvEscape(value: string): string {
  if (value.includes(",") || value.includes('"') || value.includes("\n")) {
    return `"${value.replace(/"/g, '""')}"`;
  }
  return value;
}
