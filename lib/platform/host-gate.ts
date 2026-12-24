/**
 * What one church's host may serve, when churches have their own hosts.
 *
 * Every way a request can name a church is checked here: the address in the
 * path, an order, a volunteer link or an invitation. The two routes that name it
 * in the request body check it themselves (`onOwnHost`), and staff pages are
 * covered by the session, which carries only the host's church.
 */

import type { SessionMembership } from "@/lib/auth/types";
import { db } from "@/lib/db";
import { hashToken } from "@/lib/fundraisers/volunteer-links";
import { NextResponse } from "next/server";
import { activeMembership } from "./church-access";
import { slugFromHost } from "./church-host";
import { gateFor } from "./request-gate";

export interface HostChurch {
  id: string;
  slug: string;
}

/** Callers that reach the app by a service name, and prove who they are. */
const ANY_HOST = /^\/(_next|api\/internal|api\/cron|api\/webhooks)(\/|$)/;

/** Churches come from the console on such an installation. */
const NOT_HERE = /^(\/api)?\/onboarding(\/|$)/;

/** First path segments that are not a church's address. */
const APP_SEGMENTS = ["auth", "billing", "invite", "v"];

export function servedOnAnyHost(pathname: string): boolean {
  return ANY_HOST.test(pathname);
}

/** The church this host belongs to, or null when it is nobody's. */
export async function hostChurch(headers: Headers): Promise<HostChurch | null> {
  const slug = slugFromHost(headers);
  if (!slug) return null;
  return (await (db.church.findUnique as PrismaBypass)({
    where: { slug },
    select: { id: true, slug: true },
    _bypassTenancyCheck: true,
  })) as HostChurch | null;
}

type Lookup = (value: string, churchId: string) => Promise<unknown>;

const find = (model: unknown, where: object) =>
  (model as PrismaBypass)({ where, select: { id: true } });

/** Paths that name a church's record instead of its address. */
const RECORDS: [RegExp, Lookup][] = [
  [
    /^\/api\/storefront\/orders\/([^/]+)/,
    (id, churchId) => find(db.order.findFirst, { id, churchId }),
  ],
  [
    /^(?:\/api)?\/v\/([^/]+)/,
    (token, churchId) =>
      find(db.volunteerLink.findFirst, { tokenHash: hashToken(token), churchId }),
  ],
  [
    /^(?:\/api)?\/invite\/([^/]+)/,
    (token, churchId) => find(db.invitation.findFirst, { token, churchId }),
  ],
];

/** The address a storefront path names, if it names one. */
function addressIn(pathname: string): string | undefined {
  const [first, second, third, fourth] = pathname.split("/").filter(Boolean);
  if (first === "api") {
    // Placing an order names the church in the body; the route checks it.
    const inBody = third === "orders" || (third === "stripe" && fourth === "checkout");
    return second === "storefront" && !inBody ? third : undefined;
  }
  if (!first || APP_SEGMENTS.includes(first) || gateFor(pathname).gate !== "none") return undefined;
  return first;
}

export async function belongsToChurch(pathname: string, church: HostChurch): Promise<boolean> {
  if (NOT_HERE.test(pathname)) return false;
  for (const [pattern, lookup] of RECORDS) {
    const value = pattern.exec(pathname)?.[1];
    if (value) return Boolean(await lookup(value, church.id));
  }
  const address = addressIn(pathname);
  return address === undefined || address === church.slug;
}

export const notFound = () => new NextResponse("Not found", { status: 404 });

const NOT_ON_THE_TEAM = `<!doctype html>
<html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Not on this team</title>
<body style="font-family:system-ui,sans-serif;max-width:32rem;margin:3rem auto;padding:0 1rem">
<h1>You are not on this church's team</h1>
<p>Ask an administrator to invite you, or
<a href="/auth/signout">sign out</a> and sign in with another account.</p>`;

export const notOnTeam = () =>
  new NextResponse(NOT_ON_THE_TEAM, {
    status: 403,
    headers: { "content-type": "text/html; charset=utf-8" },
  });

/**
 * The church a signed-in request acts on. On a church's host that is the host's
 * church, for its own team; elsewhere the person's first active membership.
 */
export async function actingChurch(
  user: { id: string; memberships?: SessionMembership[] },
  church: HostChurch | null,
): Promise<string | undefined> {
  // The same membership the pages use.
  if (!church) return activeMembership(user.memberships)?.churchId;
  const membership = await db.membership.findFirst({
    where: { userId: user.id, churchId: church.id, status: "ACTIVE" },
    select: { id: true },
  });
  return membership ? church.id : undefined;
}
