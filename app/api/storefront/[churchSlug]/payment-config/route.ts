import { db } from "@/lib/db";
import { churchPayments } from "@/lib/orders/church-payments";
import { fulfillmentOffered } from "@/lib/orders/fulfillment";
import { type NextRequest, NextResponse } from "next/server";

export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ churchSlug: string }> },
) {
  const { churchSlug } = await params;

  const church = await (db.church.findFirst as PrismaBypass)({
    where: { slug: churchSlug, status: "ACTIVE" },
    select: {
      id: true,
      name: true,
      settings: { select: { brandTokens: true } },
    },
    _bypassTenancyCheck: true,
  });

  if (!church) {
    return NextResponse.json({ error: "Church not found" }, { status: 404 });
  }

  const settings = church.settings as { brandTokens?: unknown } | null;

  const offered = fulfillmentOffered(settings?.brandTokens);

  return NextResponse.json({
    ...(await churchPayments(church.id as string)),
    pickupEnabled: offered.PICKUP,
    deliveryEnabled: offered.DELIVERY,
    dineInEnabled: offered.DINE_IN,
    churchName: (church as { name: string }).name,
  });
}
