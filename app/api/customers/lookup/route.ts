import { auth } from "@/lib/auth";
import { db } from "@/lib/db";
import { mayHandleCustomers } from "@/lib/rbac/customer-details";
import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";

export async function GET(req: NextRequest) {
  const session = await auth();
  if (!session?.user?.id) {
    return NextResponse.json({ error: "Unauthenticated" }, { status: 401 });
  }

  const membership = session.user.memberships?.find((m) => m.status === "ACTIVE");
  if (!membership) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  const { churchId } = membership;

  if (!(await mayHandleCustomers(session.user.id, membership))) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  const phone = req.nextUrl.searchParams.get("phone")?.replace(/\D/g, "") ?? "";
  if (phone.length < 7) {
    return NextResponse.json({ customer: null });
  }

  const customer = await db.customer.findFirst({
    where: { churchId, phoneNormalized: phone },
    select: {
      id: true,
      name: true,
      phone: true,
      email: true,
      totalOrders: true,
    },
  });

  return NextResponse.json({ customer: customer ?? null });
}
