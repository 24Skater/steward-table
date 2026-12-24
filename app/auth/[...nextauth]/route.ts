import { handlers } from "@/lib/auth";
import { addressFor, slugFromHost } from "@/lib/platform/church-host";
import { NextRequest } from "next/server";

/**
 * Auth.js writes its redirects and sign-in links from the request's URL, which
 * in a container is the address the server listens on. Where each church has a
 * host, give it that church's; NEXTAUTH_URL cannot, being one for all of them.
 */
function onChurchAddress(req: NextRequest): NextRequest {
  // The middleware has already matched this host to a church.
  const slug = slugFromHost(req.headers);
  if (!slug) return req;
  const { pathname, search } = req.nextUrl;
  return new NextRequest(addressFor(slug, req.url) + pathname + search, req);
}

export const GET = (req: NextRequest) => handlers.GET(onChurchAddress(req));
export const POST = (req: NextRequest) => handlers.POST(onChurchAddress(req));
