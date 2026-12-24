"use client";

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

/** The `<option>`s of a time-zone picker: the US zones first, then every other one. */
export function ZoneOptions({ current }: { current: string }) {
  // Listed after mounting: the server's list and the browser's can differ.
  const [all, setAll] = useState<string[]>([]);
  useEffect(() => setAll(Intl.supportedValuesOf("timeZone")), []);
  const others = [...new Set([current, ...all])].filter(
    (zone) => zone && !US_ZONES.some((us) => us.value === zone),
  );
  return (
    <>
      {US_ZONES.map((zone) => (
        <option key={zone.value} value={zone.value}>
          {zone.label}
        </option>
      ))}
      {others.map((zone) => (
        <option key={zone} value={zone}>
          {zone.replaceAll("_", " ")}
        </option>
      ))}
    </>
  );
}
