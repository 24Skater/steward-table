import { db } from "@/lib/db";

/** The stored zone, which `church-time` reads safely even when empty or unknown. */
export async function churchZone(churchId: string): Promise<string | null> {
  const church = (await (db.church.findUnique as PrismaBypass)({
    where: { id: churchId },
    select: { timezone: true },
    _bypassTenancyCheck: true,
  })) as { timezone: string } | null;
  return church?.timezone ?? null;
}
