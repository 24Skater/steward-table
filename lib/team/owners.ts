import { db } from "@/lib/db";
import type { Prisma, Role } from "@prisma/client";

/** A change the rules about owners do not allow, with the answer to give. */
export class OwnerRuleError extends Error {
  constructor(
    message: string,
    public readonly status: number,
  ) {
    super(message);
    this.name = "OwnerRuleError";
  }
}

/**
 * Runs a change to a membership. Only an owner may change an owner, and the change is
 * undone if it leaves the church with no active one.
 */
export function keepingAnOwner<T>(
  churchId: string,
  membershipId: string,
  actorRoles: readonly Role[],
  change: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
  return db.$transaction(async (tx) => {
    // One change at a time per church: two owners could otherwise demote each other.
    await tx.$queryRaw`SELECT id FROM churches WHERE id = ${churchId} FOR NO KEY UPDATE`;
    // Read after the lock: they may have become an owner while this request waited.
    const before = await tx.membership.findFirst({
      where: { id: membershipId, churchId },
      select: { roles: true },
    });
    const isOwner = before?.roles.includes("OWNER") ?? false;
    if (isOwner && !actorRoles.includes("OWNER")) {
      throw new OwnerRuleError("Only an owner can change an owner.", 403);
    }
    const result = await change(tx);
    if (isOwner) {
      const owners = await tx.membership.count({
        where: { churchId, status: "ACTIVE", roles: { has: "OWNER" } },
      });
      if (owners === 0) {
        throw new OwnerRuleError(
          "This is the church's only owner. Make someone else an owner first, then try again.",
          422,
        );
      }
    }
    return result;
  });
}
