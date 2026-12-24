import { db } from "@/lib/db";
import { addressFor, churchHostsOn } from "./church-host";

/** `addressFor`, when only the church's id is at hand. */
export async function addressOfChurch(churchId: string, otherwise: string): Promise<string> {
  if (!churchHostsOn()) return otherwise;
  const church = await db.church.findUniqueOrThrow({
    where: { id: churchId },
    select: { slug: true },
  });
  return addressFor(church.slug, otherwise);
}
