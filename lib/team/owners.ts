import { db } from "@/lib/db";
import type { Prisma } from "@prisma/client";

export const LAST_OWNER =
  "This is the church's only owner. Make someone else an owner first, then try again.";

export class LastOwnerError extends Error {
  constructor() {
    super(LAST_OWNER);
    this.name = "LastOwnerError";
  }
}

/** Runs a change to a membership, undoing it if it leaves the church with no active owner. */
export function keepingAnOwner<T>(
  churchId: string,
  membershipId: string,
  change: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
  return db.$transaction(async (tx) => {
    // One change at a time per church: two owners could otherwise demote each other.
    await tx.$queryRaw`SELECT id FROM churches WHERE id = ${churchId} FOR NO KEY UPDATE`;
    const before = await tx.membership.findFirst({
      where: { id: membershipId, churchId },
      select: { roles: true },
    });
    const result = await change(tx);
    if (before?.roles.includes("OWNER")) {
      const owners = await tx.membership.count({
        where: { churchId, status: "ACTIVE", roles: { has: "OWNER" } },
      });
      if (owners === 0) throw new LastOwnerError();
    }
    return result;
  });
}
