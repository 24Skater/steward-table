import { db } from "@/lib/db";
import { serves } from "@/lib/delivery/serves";
import { isDeliveryEligible } from "@/lib/fundraisers/delivery-eligibility";
import { mayMessageGuest } from "@/lib/notifications/guest-limits";
import { churchPayments } from "@/lib/orders/church-payments";
import { effectQueue, quietQueue } from "@/lib/orders/effect-queue";
import { orderContact } from "@/lib/orders/order-contact";
import { takesAtCounter } from "@/lib/orders/payment-methods";
import { SLOT_FILLED, createInSlot } from "@/lib/orders/pickup-time";
import { isUniqueViolation, placedBefore } from "@/lib/orders/placed-before";
import { priceLines } from "@/lib/orders/price-lines";
import { type Refusal, checkShopperOrder } from "@/lib/orders/shopper-order";
import { InvalidTransitionError, transition } from "@/lib/orders/transitions";
import { BAD_TIME, instantOf, isTimeValue } from "@/lib/time/church-time";
import { churchZone } from "@/lib/time/church-zone";
import type { Channel, PaymentMethod, Prisma } from "@prisma/client";

export interface CartModifierPayload {
  groupName: string;
  optionName: string;
  priceDelta: number;
}

export interface CartItemPayload {
  itemId: string;
  catalogId: string;
  itemName: string;
  quantity: number;
  // The client's prices are for its own display; the order is priced from the database.
  basePrice: number;
  modifiers: CartModifierPayload[];
  totalPrice: number;
}

export interface DeliveryAddressPayload {
  line1: string;
  city: string;
  region: string;
  postalCode: string;
  country: string;
}

export interface CreateOrderParams {
  churchId: string;
  currency: string;
  customerName: string;
  phone?: string | null;
  email?: string | null;
  notes?: string | null;
  fulfillment: "PICKUP" | "DELIVERY" | "DINE_IN";
  paymentMethod?: string;
  scheduledFor?: string | null;
  smsOptIn?: boolean;
  tip?: number;
  expectedTotal?: number | null;
  zoneId?: string | null;
  deliveryAddress?: DeliveryAddressPayload | null;
  items: CartItemPayload[];
  channel: Channel;
  takenById?: string | null;
  takenByName?: string | null;
  clientRequestId?: string | null;
  markPaidCash?: boolean;
  /** Staff taking the order may leave the zone's delivery fee off. */
  waiveDeliveryFee?: boolean;
  /** Given by callers the public can reach, whose messages are limited. */
  headers?: Headers;
}

export type CreateOrderResult =
  | { ok: true; orderId: string; orderNumber: number; deduplicated: boolean }
  | Refusal;

export async function createStorefrontOrder(params: CreateOrderParams): Promise<CreateOrderResult> {
  // 1. Idempotency: a repeat gets the first copy's order, before and after any refusal
  // that the first copy itself may have caused (the last pickup place).
  const repeat = async () => {
    const earlier = await placedBefore(params.churchId, params.clientRequestId);
    return earlier && answerRepeat(params, earlier);
  };
  const earlier = await repeat();
  if (earlier) return earlier;

  // 2. Catalog validation
  const firstCatalogId = params.items[0]?.catalogId;
  if (!firstCatalogId) {
    return { ok: false, status: 400, error: "Invalid items" };
  }
  if (params.scheduledFor && !isTimeValue(params.scheduledFor)) {
    return { ok: false, status: 422, error: BAD_TIME };
  }

  const catalog = await db.catalog.findFirst({
    where: { id: firstCatalogId, churchId: params.churchId },
    select: { id: true, status: true, minItemsForDelivery: true },
  });

  if (!catalog) {
    return { ok: false, status: 400, error: "Invalid catalog" };
  }

  if (catalog.status !== "OPEN") {
    return { ok: false, status: 409, error: "This catalog is no longer accepting orders" };
  }

  // 3. Min-items check for DELIVERY
  if (params.fulfillment === "DELIVERY") {
    const totalItemCount = params.items.reduce((sum, item) => sum + item.quantity, 0);
    if (!isDeliveryEligible(totalItemCount, catalog.minItemsForDelivery)) {
      return {
        ok: false,
        status: 422,
        error: `Delivery requires at least ${catalog.minItemsForDelivery} items. Add more, or choose pickup.`,
      };
    }
  }

  const checked = await checkedLines(params);
  if (!checked.ok) return (await repeat()) ?? checked;
  const { lines, zone } = checked;

  // 4. Customer find-or-create (verbatim from storefront route)
  const customerId = await findOrCreateCustomer(params.churchId, params);

  // 5. Get next order number atomically via upsert on OrderCounter
  const counter = await db.orderCounter.upsert({
    where: { churchId: params.churchId },
    create: { churchId: params.churchId, value: 1 },
    update: { value: { increment: 1 } },
    select: { value: true },
  });

  // 6. Totals and payment method resolution
  const subtotal = lines.reduce((sum, line) => sum + line.total, 0);
  const tipAmount = typeof params.tip === "number" && params.tip >= 0 ? Math.round(params.tip) : 0;
  const charged = params.fulfillment === "DELIVERY" && !params.waiveDeliveryFee;
  const deliveryFee = charged ? (zone?.feeCents ?? 0) : 0;
  const orderTotal = subtotal + deliveryFee + tipAmount;

  const resolvedPaymentMethod: PaymentMethod =
    params.paymentMethod === "cash"
      ? "CASH"
      : params.paymentMethod === "zelle"
        ? "ZELLE"
        : "PAY_ON_PICKUP";

  // 7. Create order with items and payment
  const scheduledFor = params.scheduledFor
    ? instantOf(params.scheduledFor, await churchZone(params.churchId))
    : null;
  const save = (client: Pick<typeof db, "order">) =>
    client.order.create({
      data: {
        churchId: params.churchId,
        catalogId: catalog.id,
        customerId,
        number: counter.value,
        channel: params.channel,
        fulfillment: params.fulfillment,
        status: "DRAFT",
        currency: params.currency,
        subtotal,
        tax: 0,
        tip: tipAmount,
        total: orderTotal,
        notes: params.notes ?? null,
        scheduledFor,
        takenById: params.takenById ?? null,
        takenByName: params.takenByName ?? null,
        clientRequestId: params.clientRequestId ?? null,
        receiptLanguageVersion: 1,
        // In the same write as the order, so that neither is ever saved without the other.
        ...deliveryOf(params, zone?.id ?? null),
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
            method: resolvedPaymentMethod,
            status: params.markPaidCash ? "CAPTURED" : "PENDING",
            amount: orderTotal,
            currency: params.currency,
            metadata: { ...orderContact(params) },
          },
        },
      },
      select: { id: true, number: true },
    });
  let order: { id: string; number: number } | null;

  try {
    // Staff and volunteers may fill a slot past its limit, as before.
    order =
      params.channel === "ONLINE"
        ? await createInSlot(params.churchId, params.fulfillment, scheduledFor, save)
        : await save(db);
  } catch (err) {
    // 8. Two copies at once: the unique clientRequestId lets one in.
    const winner = isUniqueViolation(err) ? await repeat() : null;
    if (winner) return winner;
    throw err;
  }
  if (!order) return (await repeat()) ?? SLOT_FILLED;

  // 9. Transition DRAFT → SUBMITTED to fire side effects (email, SMS, inventory)
  await submit(params, order.id);

  return { ok: true, orderId: order.id, orderNumber: order.number, deduplicated: false };
}

function deliveryOf(params: CreateOrderParams, zoneId: string | null) {
  const address = params.fulfillment === "DELIVERY" ? params.deliveryAddress : null;
  if (!address) return {};
  const { line1, city, region, postalCode, country } = address;
  const recipient = { recipientName: params.customerName.trim(), phone: params.phone ?? "" };
  return {
    deliveryInfo: {
      create: { zoneId, ...recipient, line1, city, region, postalCode, country },
    },
  };
}

async function submit(params: CreateOrderParams, orderId: string): Promise<void> {
  const quiet = params.headers && !(await mayMessageGuest(params.headers, params.churchId, params));
  try {
    await transition(orderId, "SUBMITTED", {
      actorId: params.takenById ?? undefined,
      queue: quiet ? quietQueue : effectQueue,
    });
  } catch (err) {
    // Staff canceled it in the moment since it was saved; the order page says so.
    if (!(err instanceof InvalidTransitionError)) throw err;
  }
}

/** What a repeat is told. An order left half-placed is sent on first. */
async function answerRepeat(
  params: CreateOrderParams,
  earlier: NonNullable<Awaited<ReturnType<typeof placedBefore>>>,
): Promise<CreateOrderResult> {
  const refuse = (error: string) => ({ ok: false as const, status: 409, error });
  if (earlier.status === "CANCELED") {
    return refuse("That order was canceled. Reload the page and order again.");
  }
  if (earlier.status === "DRAFT") {
    if (earlier.byCard) {
      return refuse("That order was not paid by card. Reload the page and order again.");
    }
    // Two copies here at once: one makes the move and the other finds it made.
    await submit(params, earlier.id);
  }
  return { ok: true, orderId: earlier.id, orderNumber: earlier.number, deduplicated: true };
}

/** Guests are held to the menu's rules; staff and volunteers sell as they always have. */
async function checkedLines(params: CreateOrderParams) {
  if (params.channel === "ONLINE") {
    // Nothing due needs no way of paying; the price check below holds the total to it.
    const due = params.expectedTotal !== 0;
    if (due && !takesAtCounter(params.paymentMethod, await churchPayments(params.churchId))) {
      const error = "That way of paying is not offered. Reload the page and choose another.";
      return { ok: false as const, status: 422, error };
    }
    return checkShopperOrder({ id: params.churchId, currency: params.currency }, params);
  }
  const lines = await priceLines(params.churchId, params.items, { openOnly: true });
  if (!Array.isArray(lines)) {
    return { ok: false as const, status: 400, error: lines.error };
  }
  return { ok: true as const, lines, zone: await zoneAtCounter(params) };
}

/** The named zone if it serves the postcode, or else the one that does. None serving it: no fee. */
async function zoneAtCounter(params: CreateOrderParams) {
  if (params.fulfillment !== "DELIVERY" && !params.zoneId) return null;
  const zones = await db.deliveryZone.findMany({
    where: { churchId: params.churchId },
    orderBy: { name: "asc" },
  });
  const code = params.deliveryAddress?.postalCode ?? "";
  const serving = zones.filter((z) => serves(z, code));
  return serving.find((z) => z.id === params.zoneId) ?? serving[0] ?? null;
}

/**
 * Guest customer find-or-create with dedup:
 * phone-normalized first, then email, then anonymous. A match is used as it is:
 * see order-contact.ts.
 */
async function findOrCreateCustomer(
  churchId: string,
  params: Pick<CreateOrderParams, "customerName" | "phone" | "email" | "smsOptIn">,
): Promise<string> {
  const phoneNormalized = params.phone?.replace(/\D/g, "") || null;
  const emailNormalized = params.email?.trim().toLowerCase() || null;

  if (phoneNormalized) {
    const existing = await db.customer.findFirst({
      where: { churchId, phoneNormalized },
      select: { id: true },
    });

    if (existing) return existing.id;

    const created = await db.customer.create({
      data: {
        churchId,
        name: params.customerName.trim(),
        phone: params.phone ?? null,
        phoneNormalized,
        email: params.email?.trim() ?? null,
        emailNormalized,
        smsOptIn: params.smsOptIn ?? false,
      },
      select: { id: true },
    });
    return created.id;
  }

  if (emailNormalized) {
    // No phone but email — try dedup by email
    const existing = await db.customer.findFirst({
      where: { churchId, emailNormalized },
      select: { id: true },
    });

    if (existing) {
      return existing.id;
    }

    const created = await db.customer.create({
      data: {
        churchId,
        name: params.customerName.trim(),
        email: params.email?.trim(),
        emailNormalized,
      },
      select: { id: true },
    });
    return created.id;
  }

  // No phone, no email — create anonymous guest customer
  const created = await db.customer.create({
    data: {
      churchId,
      name: params.customerName.trim(),
    },
    select: { id: true },
  });
  return created.id;
}
