import { createHash, randomUUID } from "node:crypto";
import { db } from "@/lib/db";

const HOUR = 60 * 60 * 1000;

/** What is being counted, and how many of it an hour allows. */
export type Limit = [key: string, max: number];

/** A key holds a hash: the table is not the place for addresses and numbers. */
export const hashed = (value: string) => createHash("sha256").update(value).digest("hex");

/** The entry the nearest proxy added. Anything before it is the caller's to invent. */
export function clientAddress(headers: Headers): string | null {
  return headers.get("x-forwarded-for")?.split(",").at(-1)?.trim() || null;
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
