/** The church's pickup hours and slot limit, shared by the slot list and the order check. */

import { db } from "@/lib/db";
import { BAD_TIME, churchDay, instantOf, isTimeValue, wallTime } from "@/lib/time/church-time";
import { churchZone } from "@/lib/time/church-zone";
import type { Prisma } from "@prisma/client";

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

const two = (n: number) => String(n).padStart(2, "0");

/**
 * The pickup times of one day on the church's clock: the only ones a guest may choose.
 * A time the clocks skip is left out, and one that happens twice is listed once.
 */
export function slotTimes(
  day: string,
  zone: string | null,
  { startHour, endHour, intervalMinutes }: ReturnType<typeof pickupSettings>,
): { value: string; time: Date }[] {
  const step = Math.max(1, Math.floor(intervalMinutes));
  const slots = [];
  const end = Math.min(endHour * 60, 24 * 60);
  for (let m = Math.ceil((Math.max(startHour, 0) * 60) / step) * step; m < end; m += step) {
    const value = `${day}T${two(Math.floor(m / 60))}:${two(m % 60)}:00`;
    const time = instantOf(value, zone);
    if (wallTime(time, zone) === value.slice(0, 16)) slots.push({ value, time });
  }
  return slots;
}

async function settingsOf(churchId: string) {
  const settings = await db.churchSettings.findFirst({
    where: { churchId },
    select: { brandTokens: true },
  });
  return pickupSettings(settings?.brandTokens);
}

/** How long a card payment page stays open; Stripe wants at least 30 minutes. */
export const PAYMENT_PAGE_MINUTES = 40;
const LATE_NOTICE_MINUTES = 5;

/**
 * The orders that hold a pickup place. A card checkout walked away from stops holding
 * one once its payment page has expired, whether or not Stripe says so. A payment
 * that was made in time and is reported late still confirms the order.
 */
export function holdingAPlace(): Prisma.OrderWhereInput {
  const age = (PAYMENT_PAGE_MINUTES + LATE_NOTICE_MINUTES) * 60_000;
  return {
    status: { notIn: ["CANCELED", "REFUNDED"] },
    NOT: {
      status: "DRAFT",
      createdAt: { lt: new Date(Date.now() - age) },
      payments: { some: { method: "STRIPE_CARD", status: { not: "CAPTURED" } } },
    },
  };
}

const takenAt = (client: Pick<typeof db, "order">, churchId: string, time: Date) =>
  client.order.count({ where: { churchId, scheduledFor: time, ...holdingAPlace() } });

const FULL = "That pickup time is full. Choose another time.";

/** Why a chosen time cannot be taken, or null. */
export async function pickupTimeRefusal(
  churchId: string,
  fulfillment: string,
  scheduledFor: string | null | undefined,
): Promise<string | null> {
  if (!scheduledFor) return null;
  if (!isTimeValue(scheduledFor)) return BAD_TIME;
  const zone = await churchZone(churchId);
  const time = instantOf(scheduledFor, zone);
  if (time.getTime() < Date.now()) return "That time has passed. Choose another time.";
  if (fulfillment !== "PICKUP") return null;

  const settings = await settingsOf(churchId);
  const wall = wallTime(time, zone);
  const hour = Number(wall.slice(11, 13)) + Number(wall.slice(14, 16)) / 60;
  if (hour < settings.startHour || hour >= settings.endHour) {
    return "That time is outside pickup hours. Choose another time.";
  }
  const offered = slotTimes(churchDay(time, zone), zone, settings);
  if (!offered.some((slot) => slot.time.getTime() === time.getTime())) {
    return "That is not one of the pickup times. Choose a time from the list.";
  }
  if (settings.maxPerSlot === 0) return null;
  return (await takenAt(db, churchId, time)) < settings.maxPerSlot ? null : FULL;
}

/**
 * Saves an order into a pickup slot with the slot locked, so that guests ordering at
 * the same moment cannot both take its last place. Null when it filled first.
 */
export async function createInSlot<T>(
  churchId: string,
  fulfillment: string,
  time: Date | null,
  create: (client: Pick<typeof db, "order">) => Promise<T>,
): Promise<T | null> {
  if (!time || fulfillment !== "PICKUP") return create(db);
  const { maxPerSlot } = await settingsOf(churchId);
  if (maxPerSlot === 0) return create(db);
  return db.$transaction(
    async (tx) => {
      const key = `${churchId} ${time.toISOString()}`;
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
      return (await takenAt(tx, churchId, time)) < maxPerSlot ? create(tx) : null;
    },
    { maxWait: 10_000, timeout: 10_000 },
  );
}

export const SLOT_FILLED = { ok: false as const, status: 422, error: FULL, reloadTimes: true };
