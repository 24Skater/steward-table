/**
 * Entitlement for the church a request actually acts on.
 *
 * The middleware knows only the first active membership. A person can belong to
 * several churches, so a route that acts on a church named by the request or by
 * the resource has to ask about that one.
 */

import type { SessionMembership } from "@/lib/auth/types";
import { NextResponse } from "next/server";
import { type EntitlementDecision, checkEntitlement, isMutationMethod } from "./entitlements";

type RefusalReason = Extract<EntitlementDecision, { allow: false }>["reason"];

/** The one 402 body for a request this church may not make. */
export function subscriptionRequired(reason: RefusalReason): NextResponse {
  return NextResponse.json({ error: "subscription_required", reason }, { status: 402 });
}

export function activeMembership(
  memberships: SessionMembership[] | undefined,
): SessionMembership | undefined {
  return memberships?.find((m) => m.status === "ACTIVE");
}

/** The 402 to return, or null when the church may make this request. */
export async function refusalFor(churchId: string, method: string): Promise<NextResponse | null> {
  const entitlement = await checkEntitlement(churchId, isMutationMethod(method));
  return entitlement.allow ? null : subscriptionRequired(entitlement.reason);
}

/**
 * The person's active membership in that church, undefined when there is none,
 * or the 402 to return when the church may not make this request.
 */
export async function membershipFor(
  memberships: SessionMembership[] | undefined,
  churchId: string,
  method: string,
): Promise<SessionMembership | NextResponse | undefined> {
  const membership = memberships?.find((m) => m.churchId === churchId && m.status === "ACTIVE");
  // The middleware has already checked the first active church on every API route.
  if (!membership || membership === activeMembership(memberships)) return membership;
  return (await refusalFor(churchId, method)) ?? membership;
}
