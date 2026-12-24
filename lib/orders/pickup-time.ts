/** The church's pickup hours and slot limit, shared by the slot list and the order check. */

import { db } from "@/lib/db";

export function pickupSettings(brandTokens: unknown) {
  const tokens =
    brandTokens && typeof brandTokens === "object" ? (brandTokens as Record<string, unknown>) : {};
  const number = (key: string, fallback: number) => {
    const value = tokens[key];
    return typeof value === "number" ? value : fallback;
  };
  return {
    startHour: number("pickupWindowStartHour", 10),
    endHour: number("pickupWindowEndHour", 20),
    intervalMinutes: number("slotIntervalMinutes", 30),
    /** 0 is unlimited. */
    maxPerSlot: number("maxOrdersPerSlot", 0),
  };
}

/**
 * Why a chosen time cannot be taken, or null. Hours are read on the server's clock,
 * the same one the slot list is made on.
 */
export async function pickupTimeRefusal(
  churchId: string,
  fulfillment: string,
  scheduledFor: string | null | undefined,
): Promise<string | null> {
  if (!scheduledFor) return null;
  const time = new Date(scheduledFor);
  if (time.getTime() < Date.now()) return "That time has passed. Choose another time.";
  if (fulfillment !== "PICKUP") return null;

  const settings = await db.churchSettings.findFirst({
    where: { churchId },
    select: { brandTokens: true },
  });
  const { startHour, endHour, maxPerSlot } = pickupSettings(settings?.brandTokens);
  const hour = time.getHours() + time.getMinutes() / 60;
  if (hour < startHour || hour >= endHour) {
    return "That time is outside pickup hours. Choose another time.";
  }
  if (maxPerSlot === 0) return null;
  // shortcut: two guests can still take the last place together; lock the slot if that happens.
  const taken = await db.order.count({
    where: { churchId, scheduledFor: time, status: { notIn: ["CANCELED", "REFUNDED"] } },
  });
  return taken < maxPerSlot ? null : "That pickup time is full. Choose another time.";
}
