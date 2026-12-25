/**
 * The first owner of a church the console signed up: an account for the address
 * and an OWNER membership. The account has no password, so the only ways in are
 * the ones that prove the address: an emailed link or a provider that verified it.
 */

import { type SsoProfileClaims, hasVerifiedEmail } from "@/lib/auth/sso";
import type { Prisma } from "@prisma/client";
import { decodeJwt } from "jose";

/** The address's account is in a church and cannot be trusted: a person has to sort it out. */
export class OwnerAccountConflict extends Error {
  constructor(public readonly userId: string) {
    super("owner_account_conflict");
  }
}

/** Whether the provider behind a linked sign-in had verified this address. */
function vouchesFor(idToken: string | null, email: string): boolean {
  if (!idToken) return false;
  try {
    // Auth.js checked the signature when it stored the token.
    const claims = decodeJwt(idToken) as SsoProfileClaims;
    return claims.email?.toLowerCase() === email && hasVerifiedEmail(claims);
  } catch {
    return false;
  }
}

const HELD_BY = {
  id: true,
  passwordHash: true,
  deletedAt: true,
  accounts: { select: { id_token: true } },
  memberships: {
    // Suspending is a button somebody can undo, so that church still counts.
    where: { status: { in: ["ACTIVE", "SUSPENDED"] }, church: { deletedAt: null } },
    select: { id: true },
    take: 1,
  },
} satisfies Prisma.UserSelect;

/** False when somebody who never proved the address can be signed in as this account. */
function onlyItsOwner(
  user: Prisma.UserGetPayload<{ select: typeof HELD_BY }>,
  email: string,
): boolean {
  // Even beside a proven address: whoever set it, or a session it opened, may remain.
  if (user.deletedAt || user.passwordHash) return false;
  return user.accounts.every((account) => vouchesFor(account.id_token, email));
}

/**
 * The account to make owner. One that somebody else may hold gives up the address
 * to a new one: sessions cannot be revoked, so no change to it would shut them out.
 */
async function accountFor(tx: Prisma.TransactionClient, email: string): Promise<string> {
  const user = await tx.user.findUnique({
    where: { email, ...({ withDeleted: true } as object) },
    select: HELD_BY,
  });
  if (user && onlyItsOwner(user, email)) return user.id;
  if (user) {
    // Taking the address would end their sign-in to a church they are in.
    if (user.memberships.length > 0) throw new OwnerAccountConflict(user.id);
    await tx.user.update({ where: { id: user.id }, data: { email: null } });
    // A linked sign-in left behind would refuse the same person on the new account.
    await tx.account.deleteMany({ where: { userId: user.id } });
    console.warn(`[provision] user ${user.id} never proved its address and no longer holds it.`);
  }
  const made = await tx.user.create({ data: { email }, select: { id: true } });
  return made.id;
}

/** Makes this address the owner, unless the church already has an active one. */
export async function ensureOwner(
  tx: Prisma.TransactionClient,
  churchId: string,
  email: string,
): Promise<void> {
  // One call at a time per church: two could each see no owner.
  await tx.$queryRaw`SELECT id FROM churches WHERE id = ${churchId} FOR NO KEY UPDATE`;
  const owners = await tx.membership.count({
    where: {
      churchId,
      status: "ACTIVE",
      roles: { has: "OWNER" },
      // An account that cannot sign in owns nothing.
      user: { deletedAt: null, email: { not: null } },
    },
  });
  if (owners > 0) return;

  const userId = await accountFor(tx, email);
  const owner = { roles: ["OWNER" as const], status: "ACTIVE" as const };
  await tx.membership.upsert({
    where: { userId_churchId: { userId, churchId } },
    create: { userId, churchId, ...owner },
    update: owner,
  });
}
