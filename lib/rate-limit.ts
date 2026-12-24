import { createHash, randomUUID } from "node:crypto";
import { db } from "@/lib/db";

const HOUR = 60 * 60 * 1000;

/** What is being counted, and how many of it an hour allows. */
export type Limit = [key: string, max: number];

/** A key holds a hash: the table is not the place for addresses and numbers. */
export const hashed = (value: string) => createHash("sha256").update(value).digest("hex");

/**
 * The client, as the outermost of TRUSTED_PROXY_HOPS proxies saw it: each proxy
 * appends what it received from, and anything further left is the caller's to
 * invent. Null when there are fewer entries than proxies.
 */
export function clientAddress(headers: Headers): string | null {
  const hops = Math.max(1, Number.parseInt(process.env.TRUSTED_PROXY_HOPS ?? "1", 10) || 1);
  const entries = headers.get("x-forwarded-for")?.split(",") ?? [];
  const address = entries
    .map((entry) => entry.trim())
    .filter(Boolean)
    .at(-hops);
  return address ? network(address) : null;
}

/** One IPv6 subscriber holds a whole /64, so that is what gets counted. */
function network(address: string): string {
  // Some proxies add the port, which differs on every connection.
  const v4 = address.match(/(?:^|:)((?:\d{1,3}\.){3}\d{1,3})(?::\d+)?$/)?.[1];
  if (v4 || !address.includes(":")) return v4 ?? address;
  const [head = "", tail] = address.split("::");
  const groups = head ? head.split(":") : [];
  if (tail !== undefined) {
    const rest = tail ? tail.split(":") : [];
    const zeros = Math.max(0, 8 - groups.length - rest.length);
    groups.push(...Array<string>(zeros).fill("0"), ...rest);
  }
  return groups
    .slice(0, 4)
    .map((group) => Number.parseInt(group, 16).toString(16))
    .join(":");
}

/**
 * Counts this use against every limit and says whether all of them allow it. A
 * refused use is not counted, so a limit always clears within the hour.
 *
 * Counted in Auth.js's token table, which already has an identifier and an
 * expiry, so it holds across instances with no new table. The "limit:" prefix
 * keeps these rows apart from sign-in tokens.
 */
export async function withinLimits(limits: Limit[]): Promise<boolean> {
  const now = new Date();
  await db.verificationToken.deleteMany({
    where: { identifier: { startsWith: "limit:" }, expires: { lt: now } },
  });
  const rows = limits.map(([key]) => ({
    identifier: `limit:${key}`,
    token: randomUUID(),
    expires: new Date(now.getTime() + HOUR),
  }));
  // Written before counting, so requests arriving together cannot all get in.
  await db.verificationToken.createMany({ data: rows });
  const counts = await Promise.all(
    rows.map(({ identifier }) => db.verificationToken.count({ where: { identifier } })),
  );
  const allowed = limits.every(([, max], i) => (counts[i] ?? 0) <= max);
  if (!allowed) {
    await db.verificationToken.deleteMany({ where: { token: { in: rows.map((r) => r.token) } } });
  }
  return allowed;
}
