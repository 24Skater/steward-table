import { auth } from "@/lib/auth";
import { db } from "@/lib/db";
import { mayActOnOrder, orderPassName } from "@/lib/orders/guest-pass";
import { getPaymentAdapter } from "@/lib/payments";
import { type NextRequest, NextResponse } from "next/server";

interface RequestBody {
  orderId?: string;
}

interface OrderItem {
  quantity: number;
  unitPrice: number;
  itemName: string;
}

export async function POST(req: NextRequest): Promise<NextResponse> {
  const body = (await req.json().catch(() => null)) as RequestBody | null;

  if (!body?.orderId) {
    return NextResponse.json({ error: "Missing orderId" }, { status: 400 });
  }

  const order = await (db.order.findUnique as PrismaBypass)({
    where: { id: body.orderId },
    include: {
      items: {
        select: {
          quantity: true,
          unitPrice: true,
          itemName: true,
        },
      },
      church: {
        include: { settings: true },
      },
      customer: { select: { userId: true } },
    },
    _bypassTenancyCheck: true,
  });

  if (!order) {
    return NextResponse.json({ error: "Order not found" }, { status: 404 });
  }

  const session = await auth();
  const allowed = mayActOnOrder({
    orderId: order.id,
    pass: req.cookies.get(orderPassName(order.id))?.value,
    customerUserId: order.customer?.userId,
    userId: session?.user?.id,
  });
  if (!allowed) {
    return NextResponse.json(
      { error: "Pay from the browser that placed this order, or contact the church." },
      { status: 403 },
    );
  }
  if (order.status !== "DRAFT" && order.status !== "SUBMITTED") {
    return NextResponse.json({ error: "This order no longer needs payment." }, { status: 409 });
  }

  // Check whether the church has a Stripe key configured
  const stripeKeyRow = await (db.apiKey.findFirst as PrismaBypass)({
    where: { churchId: order.churchId, provider: "stripe", isLive: true },
    select: { id: true },
    _bypassTenancyCheck: true,
  });

  if (!stripeKeyRow) {
    // No Stripe configured — order proceeds without a payment step
    return NextResponse.json({ skipPayment: true });
  }

  const stripeMode = (order.church?.settings?.stripeMode ?? "BYO") as string;
  const adapter = getPaymentAdapter(stripeMode === "CONNECT" ? "CONNECT" : "BYO");

  const baseUrl = req.nextUrl.origin;
  const churchSlug = order.church?.slug as string;

  try {
    const checkout = await adapter.createCheckoutSession({
      orderId: order.id,
      churchId: order.churchId,
      lineItems: (order.items as OrderItem[]).map((item) => ({
        name: item.itemName,
        unitAmount: item.unitPrice,
        quantity: item.quantity,
      })),
      successUrl: `${baseUrl}/${churchSlug}/checkout/success?orderId=${order.id}&session_id={CHECKOUT_SESSION_ID}`,
      cancelUrl: `${baseUrl}/${churchSlug}/checkout/cancel?orderId=${order.id}`,
    });

    return NextResponse.json({ url: checkout.url });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Payment setup failed";
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
