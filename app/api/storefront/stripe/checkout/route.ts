import { db } from "@/lib/db";
import { tellStripeKeyRefused } from "@/lib/notifications/stripe-key";
import { orderInputError } from "@/lib/orders/check-input";
import { createStorefrontOrder } from "@/lib/orders/create-storefront-order";
import { quietQueue } from "@/lib/orders/effect-queue";
import { setOrderPass } from "@/lib/orders/guest-pass";
import { orderContact } from "@/lib/orders/order-contact";
import { openPaymentPage } from "@/lib/orders/payment-page";
import { SLOT_FILLED, createInSlot } from "@/lib/orders/pickup-time";
import { isUniqueViolation, placedBefore } from "@/lib/orders/placed-before";
import { checkShopperOrder } from "@/lib/orders/shopper-order";
import { transition } from "@/lib/orders/transitions";
import { addressFor, onOwnHost } from "@/lib/platform/church-host";
import { getStripeForChurch, getStripeWebhookSecret } from "@/lib/stripe/client";
import { instantOf } from "@/lib/time/church-time";
import { churchZone } from "@/lib/time/church-zone";
import type { Prisma } from "@prisma/client";
import { type NextRequest, NextResponse } from "next/server";
import Stripe from "stripe";

interface CartModifierPayload {
  groupName: string;
  optionName: string;
  priceDelta: number;
}

interface CartItemPayload {
  itemId: string;
  catalogId: string;
  itemName: string;
  quantity: number;
  basePrice: number;
  modifiers: CartModifierPayload[];
  totalPrice: number;
}

interface DeliveryAddressPayload {
  line1: string;
  city: string;
  region: string;
  postalCode: string;
  country: string;
}

interface CheckoutRequestBody {
  churchSlug: string;
  customerName: string;
  phone?: string | null;
  email?: string | null;
  notes?: string | null;
  fulfillment?: "PICKUP" | "DELIVERY" | "DINE_IN";
  zoneId?: string | null;
  scheduledFor?: string | null;
  smsOptIn?: boolean;
  tip?: number;
  expectedTotal?: number;
  deliveryAddress?: DeliveryAddressPayload | null;
  items: CartItemPayload[];
  clientRequestId?: string | null;
}

async function freeOrder(
  req: NextRequest,
  church: { id: string; currency: string },
  body: CheckoutRequestBody,
) {
  // Field by field: who took an order, and whether cash was taken, are not the guest's to say.
  const result = await createStorefrontOrder({
    churchId: church.id,
    currency: church.currency,
    customerName: body.customerName,
    phone: body.phone,
    email: body.email,
    notes: body.notes,
    fulfillment: body.fulfillment ?? "PICKUP",
    scheduledFor: body.scheduledFor,
    smsOptIn: body.smsOptIn,
    tip: body.tip,
    expectedTotal: body.expectedTotal,
    zoneId: body.zoneId,
    deliveryAddress: body.deliveryAddress,
    items: body.items,
    clientRequestId: body.clientRequestId,
    channel: "ONLINE",
    headers: req.headers,
  });
  if (!result.ok) {
    const { ok, status, ...why } = result;
    return NextResponse.json(why, { status });
  }
  return orderPlaced(result.orderId, body);
}

/** With these Stripe has surely made no payment page for the order. */
const KEY_REFUSED = new Set(["StripeAuthenticationError", "StripePermissionError"]);
const MADE_NO_PAGE = new Set(["StripeInvalidRequestError", ...KEY_REFUSED]);

/** Cancels a draft nobody can pay for, so that it does not hold its pickup time. */
async function giveUp(orderId: string, churchId: string) {
  try {
    // An earlier try may have opened a page, which can still be paid.
    const payments = await db.payment.findMany({
      where: { orderId, order: { churchId } },
      select: { metadata: true },
    });
    if (payments.some((p) => (p.metadata as { checkoutSessionId?: string })?.checkoutSessionId)) {
      return;
    }
    // The guest was never told of this order, so hears nothing of its end.
    await transition(orderId, "CANCELED", {
      reason: "Stripe would not open a payment page",
      onlyFrom: ["DRAFT"],
      queue: quietQueue,
    });
  } catch (err) {
    console.error("[stripe-checkout] could not give up the order", { orderId, churchId, err });
  }
}

async function pageRefused(err: Stripe.errors.StripeError, orderId: string, churchId: string) {
  const answer = (error: string, status = 409) => NextResponse.json({ error }, { status });
  // Not the message: it can quote what the guest typed.
  const { type, code, param, requestId } = err;
  const what = { orderId, churchId, type, code, param, requestId };
  console.error("[stripe-checkout] payment page refused", what);
  // Another copy of this request is making the page now.
  if (code === "idempotency_key_in_use") {
    return answer("Your payment page is opening. Try again in a moment.");
  }
  if (MADE_NO_PAGE.has(type)) await giveUp(orderId, churchId);
  if (KEY_REFUSED.has(type)) {
    await tellStripeKeyRefused(churchId).catch((error) =>
      console.error("[stripe-checkout] could not tell of the refused key", { churchId, error }),
    );
  }
  if (param === "customer_email") return answer("Check your email address and try again.", 400);
  // Stripe answers this key the same way for a day, and a late retry asks for an
  // expiry it no longer allows: only a new order gets past either.
  return answer("Reload the page and order again.");
}

/** Sends the guest to pay, with the pass that lets this browser see the order. */
async function payAt(stripe: Stripe, orderId: string, churchId: string, body: CheckoutRequestBody) {
  const { churchSlug, email } = body;
  let page: Stripe.Checkout.Session;
  try {
    page = await openPaymentPage(stripe, { orderId, churchId, churchSlug, email });
  } catch (err) {
    if (!(err instanceof Stripe.errors.StripeError)) throw err;
    return pageRefused(err, orderId, churchId);
  }
  const res = NextResponse.json({ sessionId: page.id, url: page.url }, { status: 200 });
  setOrderPass(res, orderId);
  return res;
}

function orderPlaced(orderId: string, body: CheckoutRequestBody) {
  const base = addressFor(body.churchSlug, process.env.NEXTAUTH_URL ?? "");
  const url = `${base}/${body.churchSlug}/checkout/success?orderId=${orderId}`;
  const res = NextResponse.json({ url }, { status: 200 });
  setOrderPass(res, orderId);
  return res;
}

/** The answer to a request that already saved its order, or null for a new one. */
async function repeated(
  req: NextRequest,
  stripe: Stripe,
  church: { id: string; currency: string },
  body: CheckoutRequestBody,
) {
  const order = await placedBefore(church.id, body.clientRequestId);
  if (!order) return null;
  if (order.status === "DRAFT") {
    // Not a card order: a free one, left half-placed, which this finishes.
    return order.byCard ? payAt(stripe, order.id, church.id, body) : freeOrder(req, church, body);
  }
  if (order.status !== "CANCELED") return orderPlaced(order.id, body);
  return NextResponse.json(
    { error: "That checkout has ended. Reload the page and order again." },
    { status: 409 },
  );
}

export async function POST(req: NextRequest) {
  let body: CheckoutRequestBody;
  try {
    body = (await req.json()) as CheckoutRequestBody;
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
    deliveryAddress,
    scheduledFor,
    smsOptIn,
    items,
  } = body;

  if (!churchSlug || !customerName?.trim() || !items?.length) {
    return NextResponse.json({ error: "Missing required fields" }, { status: 400 });
  }

  const fulfillmentType = fulfillment ?? "PICKUP";

  // Resolve church (bypass tenancy for guest checkout)
  const church = await (db.church.findFirst as PrismaBypass)({
    where: { slug: churchSlug, status: "ACTIVE" },
    select: { id: true, name: true, currency: true },
    _bypassTenancyCheck: true,
  });

  if (!church || !onOwnHost(req.headers, churchSlug)) {
    return NextResponse.json({ error: "Church not found" }, { status: 404 });
  }

  // Load Stripe for this church
  const stripe = await getStripeForChurch(church.id as string);
  // Without the webhook secret a payment is taken but never reaches the order.
  if (!stripe || !(await getStripeWebhookSecret(church.id as string))) {
    return NextResponse.json(
      {
        error:
          "Card payment is not available right now. Choose another way to pay, or contact the church.",
      },
      { status: 503 },
    );
  }

  const earlier = await repeated(req, stripe, church, body);
  if (earlier) return earlier;

  // Validate catalog belongs to church
  const firstCatalogId = items[0]?.catalogId;
  if (!firstCatalogId) {
    return NextResponse.json({ error: "Invalid items" }, { status: 400 });
  }
  const catalog = await db.catalog.findFirst({
    where: { id: firstCatalogId, churchId: church.id as string },
    select: { id: true },
  });

  if (!catalog) {
    return NextResponse.json({ error: "Invalid catalog" }, { status: 400 });
  }

  const checked = await checkShopperOrder(
    { id: church.id as string, currency: church.currency as string },
    { ...body, fulfillment: fulfillmentType },
  );
  if (!checked.ok) {
    // A copy sent at the same moment may have taken the last pickup place.
    const twin = await repeated(req, stripe, church, body);
    if (twin) return twin;
    const { ok, status, ...why } = checked;
    return NextResponse.json(why, { status });
  }
  const { lines, zone, deliveryFee: deliveryFeeCents, tip: tipAmount } = checked;
  // Stripe takes no payment of nothing: a free order is placed like any other.
  if (body.expectedTotal === 0) return freeOrder(req, church, body);

  // Find or create guest customer
  const phoneNormalized = phone?.replace(/\D/g, "") || null;
  const emailNormalized = email?.trim().toLowerCase() || null;
  let customerId: string;

  if (phoneNormalized) {
    const existing = await db.customer.findFirst({
      where: { churchId: church.id as string, phoneNormalized },
      select: { id: true },
    });

    if (existing) {
      customerId = existing.id;
    } else {
      const created = await db.customer.create({
        data: {
          churchId: church.id as string,
          name: customerName.trim(),
          phone: phone ?? null,
          phoneNormalized,
          email: email?.trim() ?? null,
          emailNormalized,
          smsOptIn: smsOptIn ?? false,
        },
        select: { id: true },
      });
      customerId = created.id;
    }
  } else if (emailNormalized) {
    const existing = await db.customer.findFirst({
      where: { churchId: church.id as string, emailNormalized },
      select: { id: true },
    });

    if (existing) {
      customerId = existing.id;
    } else {
      const created = await db.customer.create({
        data: {
          churchId: church.id as string,
          name: customerName.trim(),
          email: email?.trim(),
          emailNormalized,
        },
        select: { id: true },
      });
      customerId = created.id;
    }
  } else {
    const created = await db.customer.create({
      data: {
        churchId: church.id as string,
        name: customerName.trim(),
      },
      select: { id: true },
    });
    customerId = created.id;
  }

  // Get next order number atomically
  const counter = await db.orderCounter.upsert({
    where: { churchId: church.id as string },
    create: { churchId: church.id as string, value: 1 },
    update: { value: { increment: 1 } },
    select: { value: true },
  });

  const subtotal = lines.reduce((sum, line) => sum + line.total, 0);
  const orderTotal = subtotal + deliveryFeeCents + tipAmount;

  const contact = orderContact({ customerName, email, smsOptIn });

  // Create a DRAFT order so we have an orderId before redirecting to Stripe
  const scheduledAt = scheduledFor
    ? instantOf(scheduledFor, await churchZone(church.id as string))
    : null;
  const save = (client: Pick<typeof db, "order">) =>
    client.order.create({
      data: {
        churchId: church.id as string,
        catalogId: catalog.id,
        customerId,
        number: counter.value,
        channel: "ONLINE",
        fulfillment: fulfillmentType,
        status: "DRAFT",
        currency: church.currency as string,
        subtotal,
        tax: 0,
        tip: tipAmount,
        total: orderTotal,
        notes: notes ?? null,
        scheduledFor: scheduledAt,
        clientRequestId: body.clientRequestId || null,
        receiptLanguageVersion: 1,
        // In the same write as the order, so that neither is ever saved without the other.
        ...(fulfillmentType === "DELIVERY" &&
          deliveryAddress && {
            deliveryInfo: {
              create: {
                zoneId: zone?.id ?? null,
                recipientName: customerName.trim(),
                phone: phone ?? "",
                line1: deliveryAddress.line1,
                city: deliveryAddress.city,
                region: deliveryAddress.region,
                postalCode: deliveryAddress.postalCode,
                country: deliveryAddress.country,
              },
            },
          }),
        items: {
          create: lines.map(({ modifiers, total, ...line }) => ({
            ...line,
            modifierSnapshot: modifiers as unknown as Prisma.InputJsonValue,
            subtotal: total,
            tax: 0,
            total,
          })),
        },
        payments: {
          create: {
            method: "STRIPE_CARD",
            status: "PENDING",
            amount: orderTotal,
            currency: church.currency as string,
            metadata: { ...contact },
          },
        },
      },
      select: { id: true, number: true },
    });
  let order: { id: string; number: number } | null = null;
  try {
    order = await createInSlot(church.id as string, fulfillmentType, scheduledAt, save);
  } catch (err) {
    if (!isUniqueViolation(err)) throw err;
  }
  if (!order) {
    const twin = await repeated(req, stripe, church, body);
    if (twin) return twin;
    const { ok, status, ...why } = SLOT_FILLED;
    return NextResponse.json(why, { status });
  }

  return payAt(stripe, order.id, church.id as string, body);
}
