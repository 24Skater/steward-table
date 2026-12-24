import { db } from "@/lib/db";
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
      settings: { select: { acceptCash: true, acceptZelle: true, brandTokens: true } },
    },
    _bypassTenancyCheck: true,
  });

  if (!church) {
    return NextResponse.json({ error: "Church not found" }, { status: 404 });
  }

  // Without the webhook secret a payment is taken but never reaches the order.
  const keys = (await (db.apiKey.findMany as PrismaBypass)({
    where: { churchId: church.id, provider: { in: ["stripe", "stripe_webhook"] }, deletedAt: null },
    select: { provider: true, encrypted: true },
    _bypassTenancyCheck: true,
  })) as Array<{ provider: string; encrypted: Uint8Array }>;
  const saved = new Set(keys.filter((k) => k.encrypted.length > 0).map((k) => k.provider));
  const stripeEnabled = saved.has("stripe") && saved.has("stripe_webhook");
  const settings = church.settings as {
    acceptCash?: boolean;
    acceptZelle?: boolean;
    brandTokens?: unknown;
  } | null;

  const offered = fulfillmentOffered(settings?.brandTokens);

  return NextResponse.json({
    stripeEnabled,
    acceptCash: settings?.acceptCash ?? true,
    acceptZelle: settings?.acceptZelle ?? true,
    pickupEnabled: offered.PICKUP,
    deliveryEnabled: offered.DELIVERY,
    dineInEnabled: offered.DINE_IN,
    churchName: (church as { name: string }).name,
  });
}
