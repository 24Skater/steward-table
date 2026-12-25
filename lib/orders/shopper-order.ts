/**
 * Everything a guest's order must satisfy before it is saved or charged. The page
 * checks much of this too, but only the server's answer counts.
 */

import { db } from "@/lib/db";
import { serves } from "@/lib/delivery/serves";
import { isDeliveryEligible } from "@/lib/fundraisers/delivery-eligibility";
import { formatCurrency } from "@/lib/i18n/format-currency";
import { fulfillmentOffered } from "@/lib/orders/fulfillment";
import { pickupTimeRefusal } from "@/lib/orders/pickup-time";
import { type PricedLine, type RequestedLine, priceLines } from "@/lib/orders/price-lines";

export interface ShopperOrder {
  items: (RequestedLine & { basePrice?: number })[];
  fulfillment: "PICKUP" | "DELIVERY" | "DINE_IN";
  zoneId?: string | null;
  deliveryAddress?: { line1: string; postalCode: string } | null;
  scheduledFor?: string | null;
  tip?: number;
  /** The total the page showed. */
  expectedTotal?: number | null;
}

/** The new prices, one line for each line sent, for the page to show and accept. */
export interface PriceChange {
  total: number;
  lines: { basePrice: number; modifiers: PricedLine["modifiers"] }[];
}

export interface Refusal {
  ok: false;
  status: number;
  error: string;
  priceChange?: PriceChange;
  /** The chosen time cannot be had: the page should list the times again. */
  reloadTimes?: boolean;
}

interface Church {
  id: string;
  currency: string;
}

interface Zone {
  id: string;
  feeCents: number;
}

const refuse = (error: string, status = 422): Refusal => ({ ok: false, status, error });

const money = (church: Church, cents: number) => formatCurrency(cents, church.currency, "EN");

const WAYS = { PICKUP: "Pickup", DELIVERY: "Delivery", DINE_IN: "Dine-in" };

async function switchedOff(church: Church, order: ShopperOrder): Promise<Refusal | null> {
  const settings = await db.churchSettings.findFirst({
    where: { churchId: church.id },
    select: { brandTokens: true },
  });
  return fulfillmentOffered(settings?.brandTokens)[order.fulfillment]
    ? null
    : refuse(`${WAYS[order.fulfillment]} is not offered right now. Choose another way.`);
}

/** A church with no zones delivers anywhere for nothing, as it always has. */
async function deliveryZone(
  church: Church,
  order: ShopperOrder,
  subtotal: number,
): Promise<Zone | null | Refusal> {
  const zones = await db.deliveryZone.findMany({
    where: { churchId: church.id },
    orderBy: { name: "asc" },
  });
  if (zones.length === 0) return null;
  const { line1, postalCode } = order.deliveryAddress ?? { line1: "", postalCode: "" };
  const code = postalCode.trim().toUpperCase();
  if (!line1.trim() || !code) {
    return refuse("Enter your street address and postcode for delivery.");
  }
  const serving = zones.filter((z) => serves(z, code));
  const zone = serving.find((z) => z.id === order.zoneId) ?? serving[0];
  if (!zone) {
    return refuse(`We do not deliver to postcode ${code}. Check it, or choose pickup.`);
  }
  if (subtotal < zone.minOrderCents) {
    const short = money(church, zone.minOrderCents - subtotal);
    return refuse(
      `Delivery to ${zone.name} needs at least ${money(church, zone.minOrderCents)} of items. Add ${short} more, or choose pickup.`,
    );
  }
  return zone;
}

async function tooFewForDelivery(church: Church, order: ShopperOrder): Promise<Refusal | null> {
  const catalog = await db.catalog.findFirst({
    where: { id: order.items[0]?.catalogId, churchId: church.id },
    select: { minItemsForDelivery: true },
  });
  const count = order.items.reduce((sum, item) => sum + item.quantity, 0);
  return isDeliveryEligible(count, catalog?.minItemsForDelivery ?? null)
    ? null
    : refuse(
        `Delivery requires at least ${catalog?.minItemsForDelivery} items. Add more, or choose pickup.`,
      );
}

/** Refuses to charge anything but the total the guest was shown. */
function priceRefusal(
  church: Church,
  order: ShopperOrder,
  lines: PricedLine[],
  total: number,
  fee: number,
): Refusal | null {
  if (order.expectedTotal === total) return null;
  if (order.expectedTotal === undefined || order.expectedTotal === null) {
    return refuse(
      "This page is out of date. Reload it, check your total, and order again. Your cart is saved.",
      409,
    );
  }
  const changed: string[] = [];
  const priced = lines.map((line, i) => {
    const extras = line.modifiers.reduce((sum, m) => sum + m.priceDelta, 0);
    const sent = order.items[i];
    const shown = (sent?.modifiers ?? []).reduce(
      (sum, m) => sum + (m.priceDelta ?? 0),
      sent?.basePrice ?? 0,
    );
    if (shown !== line.unitPrice) {
      changed.push(`${line.itemName} is now ${money(church, line.unitPrice)}`);
    }
    return { basePrice: line.unitPrice - extras, modifiers: line.modifiers };
  });
  if (changed.length === 0 && fee > 0) changed.push(`delivery is now ${money(church, fee)}`);
  const what = changed.length > 0 ? `: ${[...new Set(changed)].join(", ")}` : "";
  return {
    ...refuse(
      `Prices have changed${what}. Your cart is updated — check the new total and order again.`,
      409,
    ),
    priceChange: { total, lines: priced },
  };
}

export async function checkShopperOrder(
  church: Church,
  order: ShopperOrder,
): Promise<
  { ok: true; lines: PricedLine[]; zone: Zone | null; deliveryFee: number; tip: number } | Refusal
> {
  const off = await switchedOff(church, order);
  if (off) return off;
  const other = order.items.find((item) => item.catalogId !== order.items[0]?.catalogId);
  if (other) {
    return refuse(
      `"${other.itemName ?? "An item"}" is from a separate sale. Remove it and order it on its own.`,
      400,
    );
  }
  const lines = await priceLines(church.id, order.items, { openOnly: true, shopper: true });
  if (!Array.isArray(lines)) return refuse(lines.error, 400);

  const subtotal = lines.reduce((sum, line) => sum + line.total, 0);
  let zone: Zone | null = null;
  if (order.fulfillment === "DELIVERY") {
    const found =
      (await tooFewForDelivery(church, order)) ?? (await deliveryZone(church, order, subtotal));
    if (found && "ok" in found) return found;
    zone = found;
  }
  const late = await pickupTimeRefusal(church.id, order.fulfillment, order.scheduledFor);
  if (late) return { ...refuse(late), reloadTimes: true };

  const deliveryFee = zone?.feeCents ?? 0;
  const tip = typeof order.tip === "number" && order.tip >= 0 ? Math.round(order.tip) : 0;
  const total = subtotal + deliveryFee + tip;
  return (
    priceRefusal(church, order, lines, total, deliveryFee) ?? {
      ok: true,
      lines,
      zone,
      deliveryFee,
      tip,
    }
  );
}
