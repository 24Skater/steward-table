import { db } from "@/lib/db";
import { pickupSettings, slotTimes } from "@/lib/orders/pickup-time";
import { addDays, churchDay, zoneOrUndefined } from "@/lib/time/church-time";
import { type NextRequest, NextResponse } from "next/server";

/** A real day of this century, written "YYYY-MM-DD". */
function isDay(value: string): boolean {
  const at = Date.parse(`${value}T00:00Z`);
  return /^20\d\d-\d\d-\d\d$/.test(value) && !Number.isNaN(at) && addDays(value, 0) === value;
}

interface TimeSlot {
  value: string;
  label: string;
  available: boolean;
}

const BUFFER_MINUTES = 30;

/** "15:30" as "3:30 PM". */
function formatLabel(time: string): string {
  const hours = Number(time.slice(0, 2));
  const period = hours < 12 ? "AM" : "PM";
  return `${hours % 12 === 0 ? 12 : hours % 12}:${time.slice(3, 5)} ${period}`;
}

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ churchSlug: string }> },
) {
  const { churchSlug } = await params;

  const church = await (db.church.findFirst as PrismaBypass)({
    where: { slug: churchSlug, status: "ACTIVE" },
    select: { id: true, timezone: true, settings: { select: { brandTokens: true } } },
    _bypassTenancyCheck: true,
  });

  if (!church) {
    return NextResponse.json({ error: "Church not found" }, { status: 404 });
  }

  const now = new Date();
  const today = churchDay(now, church.timezone);
  const date = req.nextUrl.searchParams.get("date") || today;
  if (!isDay(date)) {
    return NextResponse.json({ error: "Invalid date format. Use YYYY-MM-DD." }, { status: 400 });
  }

  const settings = pickupSettings(church.settings?.brandTokens);
  const earliest = now.getTime() + BUFFER_MINUTES * 60 * 1000;
  const offered = slotTimes(date, church.timezone, settings).filter(
    (slot) => slot.time.getTime() >= earliest,
  );

  // Orders already taken per slot, when the church limits them (0 = unlimited).
  const taken = new Map<number, number>();
  const last = offered.at(-1);
  if (settings.maxPerSlot > 0 && last) {
    const booked = await db.order.findMany({
      where: {
        churchId: church.id,
        scheduledFor: { gte: offered[0]?.time, lte: last.time },
        status: { notIn: ["CANCELED", "REFUNDED"] },
      },
      select: { scheduledFor: true },
    });
    for (const { scheduledFor } of booked) {
      if (!scheduledFor) continue;
      taken.set(scheduledFor.getTime(), (taken.get(scheduledFor.getTime()) ?? 0) + 1);
    }
  }

  const slots: TimeSlot[] = offered.map(({ value, time }) => ({
    value,
    label: formatLabel(value.slice(11, 16)),
    available: settings.maxPerSlot === 0 || (taken.get(time.getTime()) ?? 0) < settings.maxPerSlot,
  }));

  const timeZone = zoneOrUndefined(church.timezone) ?? null;
  return NextResponse.json({ slots, date, today, timeZone });
}
