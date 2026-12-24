"use client";

import { formatIn, zoneOrUndefined } from "@/lib/time/church-time";
import { useEffect, useState } from "react";

const US_ZONES = [
  { value: "America/New_York", label: "Eastern Time (ET)" },
  { value: "America/Chicago", label: "Central Time (CT)" },
  { value: "America/Denver", label: "Mountain Time (MT)" },
  { value: "America/Phoenix", label: "Mountain Time — Arizona (no DST)" },
  { value: "America/Los_Angeles", label: "Pacific Time (PT)" },
  { value: "America/Anchorage", label: "Alaska Time (AKT)" },
  { value: "Pacific/Honolulu", label: "Hawaii Time (HT)" },
];

/** Every zone but the US ones above, the saved one included where the browser lists none. */
export function zoneList(current: string): string[] {
  // Safari before 15.4 has no supportedValuesOf.
  const all = Intl.supportedValuesOf?.("timeZone") ?? [];
  return [...new Set([current, ...all])].filter(
    (zone) => zone && !US_ZONES.some((us) => us.value === zone),
  );
}

export function zoneNow(zone: string, at: Date): string {
  if (!zoneOrUndefined(zone)) return "";
  return `It is now ${formatIn(zone, at, { hour: "numeric", minute: "2-digit" })} there`;
}

/** The line under a picker, which names it in `aria-describedby`. */
export function ZoneClock({ id, zone }: { id: string; zone: string }) {
  // Set after mounting, as the server's minute may not be the browser's.
  const [now, setNow] = useState<Date | null>(null);
  useEffect(() => {
    setNow(new Date());
    const timer = setInterval(() => setNow(new Date()), 10_000);
    return () => clearInterval(timer);
  }, []);
  return (
    <p id={id} className="text-xs text-slate-500">
      {now && zoneNow(zone, now)}
    </p>
  );
}

/** The `<option>`s of a time-zone picker: the US zones first, then every other one. */
export function ZoneOptions({ current }: { current: string }) {
  // Listed after mounting: the server's list and the browser's can differ.
  const [others, setOthers] = useState<string[]>([current]);
  useEffect(() => setOthers(zoneList(current)), [current]);
  return (
    <>
      {US_ZONES.map((zone) => (
        <option key={zone.value} value={zone.value}>
          {zone.label}
        </option>
      ))}
      {others
        .filter((zone) => zone && !US_ZONES.some((us) => us.value === zone))
        .map((zone) => (
          <option key={zone} value={zone}>
            {zone.replaceAll("_", " ")}
          </option>
        ))}
    </>
  );
}
