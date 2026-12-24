import { auth } from "@/lib/auth";
import { extractTenantSlug } from "@/lib/platform-domain";
import { subscriptionRequired } from "@/lib/platform/church-access";
import { addressFor, churchHostsOn } from "@/lib/platform/church-host";
import { checkEntitlement, isMutationMethod } from "@/lib/platform/entitlements";
import {
  type HostChurch,
  actingChurch,
  belongsToChurch,
  hostChurch,
  notFound,
  notOnTeam,
  servedOnAnyHost,
} from "@/lib/platform/host-gate";
import { type GateKind, gateFor, isStaticAsset } from "@/lib/platform/request-gate";
import { type NextRequest, NextResponse } from "next/server";

export const runtime = "nodejs";

// Tenant host: {slug}.{appHost}, derived from PLATFORM_ROOT_DOMAIN.
// Production: grace.table.<root>. Local dev: grace.localhost:3000 via
// /etc/hosts, or localhost:3000/grace with the slug in the path.
function extractChurchSlug(req: NextRequest): string | null {
  return extractTenantSlug(req.headers.get("host"));
}

const NOT_SAVED = {
  read_only:
    "Your church's account is read-only, so this change was not saved. Update billing to make changes.",
  revoked:
    "This subscription has ended, so this change was not saved. Reactivate it to make changes.",
  not_subscribed:
    "Table is not part of your church's subscription, so this change was not saved. Ask an administrator to add it.",
} as const;

/**
 * Refuse a request the entitlement gate turned down.
 *
 * 402 for anything programmatic, a page for a person. An API client needs a
 * status it can branch on; a human needs somewhere to go.
 */
function refuse(
  req: NextRequest,
  base: string,
  pathname: string,
  reason: keyof typeof NOT_SAVED,
): NextResponse {
  if (pathname.startsWith("/api")) {
    return subscriptionRequired(reason);
  }

  // A server action posts to the page, and a redirect would replay the POST at
  // the billing page. Next shows this body as the error only for exactly this
  // content type.
  if (isMutationMethod(req.method)) {
    return new NextResponse(NOT_SAVED[reason], {
      status: 402,
      headers: { "content-type": "text/plain" },
    });
  }

  const billingUrl = new URL("/billing/required", base);
  billingUrl.searchParams.set("reason", reason);
  return NextResponse.redirect(billingUrl);
}

export async function middleware(req: NextRequest) {
  const { pathname } = req.nextUrl;

  let church: HostChurch | null = null;
  if (churchHostsOn() && !servedOnAnyHost(pathname)) {
    church = await hostChurch(req.headers);
    if (!church || !(await belongsToChurch(pathname, church))) return notFound();
  }
  // The server's own idea of its address is not one a browser can reach.
  const base = church ? addressFor(church.slug, req.url) : req.url;

  if (isStaticAsset(pathname)) {
    return NextResponse.next();
  }

  const { gate } = gateFor(pathname);

  // Handed straight back, before the storefront rewrite could relocate them
  // under a church's slug.
  if (gate === "bypass") {
    return NextResponse.next();
  }

  // Resolve church slug from subdomain. Storefront rewriting happens before the
  // entitlement gate: the storefront is public, and cutting off a church's
  // customers mid-order would punish the wrong people. The plan puts
  // public-traffic refusal at the edge, not here.
  // A church's own host is not the storefront subdomain, even where it looks like one.
  const churchSlug = church ? null : extractChurchSlug(req);

  if (churchSlug && !pathname.startsWith("/(storefront)")) {
    const url = req.nextUrl.clone();
    url.pathname = `/${churchSlug}${pathname}`;
    // Nothing below sees the rewritten path, and a host like team.{app} or
    // api.{app} turns it into a staff page or an API route. Only the public
    // storefront is served this way.
    if (gateFor(url.pathname).gate !== "none") {
      return notFound();
    }
    return NextResponse.rewrite(url);
  }

  if (gate === "none") {
    return NextResponse.next();
  }

  return gateSession(req, gate, church, base);
}

/** A staff page or API request: sign in, then this church's team and subscription. */
async function gateSession(
  req: NextRequest,
  gate: GateKind,
  church: HostChurch | null,
  base: string,
): Promise<NextResponse> {
  const { pathname } = req.nextUrl;
  const session = await auth();

  if (!session?.user?.id) {
    // An API route with no session is anonymous storefront traffic. It has no
    // organization to check, and the route authenticates its own callers.
    if (gate === "session-optional") return NextResponse.next();

    const signInUrl = new URL("/auth/sign-in", base);
    // A path, which is all the sign-in page accepts.
    signInUrl.searchParams.set("callbackUrl", `${pathname}${req.nextUrl.search}`);
    return NextResponse.redirect(signInUrl);
  }

  // Entitlement enforcement.
  //
  // The org id is already in the session: Church.id IS the console's orgId, so
  // a membership's churchId needs no lookup and no extra round trip.
  const orgId = await actingChurch({ ...session.user, id: session.user.id }, church);

  if (church && !orgId && gate === "session-required") return notOnTeam();

  const response = NextResponse.next();
  if (orgId) {
    const entitlement = await checkEntitlement(orgId, isMutationMethod(req.method));
    if (!entitlement.allow) return refuse(req, base, pathname, entitlement.reason);
    // Lets the dashboard render a read-only banner without asking again.
    if (entitlement.readOnly) response.headers.set("x-entitlement-read-only", "1");
  }

  // Attach userId to request headers for downstream use
  response.headers.set("x-user-id", session.user.id);
  return response;
}

export const config = {
  matcher: [
    // Match all paths except Next.js internals and static files
    "/((?!_next/static|_next/image|favicon.ico).*)",
  ],
};
