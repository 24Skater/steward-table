import { db } from "@/lib/db";
import { orderInputError } from "@/lib/orders/check-input";
import {
  type CartItemPayload,
  type DeliveryAddressPayload,
  createStorefrontOrder,
} from "@/lib/orders/create-storefront-order";
import { setOrderPass } from "@/lib/orders/guest-pass";
import { onOwnHost } from "@/lib/platform/church-host";
import { type NextRequest, NextResponse } from "next/server";

interface OrderRequestBody {
  churchSlug: string;
  customerName: string;
  phone?: string | null;
  email?: string | null;
  notes?: string | null;
  fulfillment?: "PICKUP" | "DELIVERY" | "DINE_IN";
  paymentMethod?: string;
  scheduledFor?: string | null;
  smsOptIn?: boolean;
  tip?: number;
  expectedTotal?: number;
  zoneId?: string | null;
  deliveryAddress?: DeliveryAddressPayload | null;
  items: CartItemPayload[];
  clientRequestId?: string | null;
}

export async function POST(req: NextRequest) {
  let body: OrderRequestBody;
  try {
    body = (await req.json()) as OrderRequestBody;
  } catch {
    return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
  }

  const invalid = orderInputError(body);
  if (invalid) {
    return NextResponse.json({ error: invalid }, { status: 400 });
  }

  const {
    churchSlug,
    customerName,
    phone,
    email,
    notes,
    fulfillment,
    paymentMethod,
    scheduledFor,
    smsOptIn,
    tip,
    expectedTotal,
    zoneId,
    deliveryAddress,
    items,
    clientRequestId,
  } = body;

  if (!churchSlug || !customerName?.trim() || !items?.length) {
    return NextResponse.json({ error: "Missing required fields" }, { status: 400 });
  }

  const fulfillmentType = fulfillment ?? "PICKUP";

  // Resolve church
  const church = await db.church.findFirst({
    where: { slug: churchSlug, status: "ACTIVE" },
    select: { id: true, currency: true },
    // eslint-disable-next-line @typescript-eslint/ban-ts-comment
    // @ts-ignore bypass tenancy for guest checkout
    _bypassTenancyCheck: true,
  });

  if (!church || !onOwnHost(req.headers, churchSlug)) {
    return NextResponse.json({ error: "Church not found" }, { status: 404 });
  }

  const result = await createStorefrontOrder({
    churchId: church.id,
    currency: church.currency,
    customerName,
    phone,
    email,
    notes,
    fulfillment: fulfillmentType,
    paymentMethod,
    scheduledFor,
    smsOptIn,
    tip,
    expectedTotal,
    zoneId,
    deliveryAddress,
    items,
    channel: "ONLINE",
    clientRequestId,
    headers: req.headers,
  });

  if (!result.ok) {
    const { ok, status, ...why } = result;
    return NextResponse.json(why, { status });
  }

  const res = NextResponse.json(
    { orderId: result.orderId, orderNumber: result.orderNumber },
    { status: 201 },
  );
  setOrderPass(res, result.orderId);
  return res;
}
