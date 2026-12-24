/**
 * One public address per church, for an installation that gives each church its
 * own host: PLATFORM_CHURCH_HOST="{slug}-table.example.org". There the whole app,
 * storefront and staff alike, is served on that host, and nothing of another
 * church is. Unset, as on a self-hosted install, every function here is a no-op.
 */

const PLACEHOLDER = "{slug}";
const SLUG_PATTERN = /^[a-z0-9][a-z0-9-]*$/;
/** One value or none: a list from a chain of proxies breaks every Auth.js call. */
const FORWARDED_SCHEME = /^(https?)?$/i;

function template(): string | null {
  return process.env.PLATFORM_CHURCH_HOST?.trim().toLowerCase() || null;
}

export function churchHostsOn(): boolean {
  return template() !== null;
}

/** What would stop church hosts working, in words for whoever runs the server. */
export function configProblems(): string[] {
  if (!churchHostsOn()) return [];
  const problems: string[] = [];
  if (!template()?.includes(PLACEHOLDER)) {
    problems.push(`PLATFORM_CHURCH_HOST has no ${PLACEHOLDER}, so no page will be found.`);
  }
  if (template()?.includes("/")) {
    problems.push(
      'PLATFORM_CHURCH_HOST is a host name, with no "/": a scheme or slash matches none.',
    );
  }
  for (const name of ["NEXTAUTH_URL", "AUTH_URL"]) {
    if (process.env[name]) {
      problems.push(`Unset ${name}: it sends every church's sign-in to that one address.`);
    }
  }
  if (!process.env.PLATFORM_ROOT_DOMAIN && !process.env.NEXT_PUBLIC_PLATFORM_ROOT_DOMAIN) {
    problems.push("Set PLATFORM_ROOT_DOMAIN: without it email is sent from a localhost address.");
  }
  return problems;
}

export function churchHost(slug: string): string | null {
  return template()?.replace(PLACEHOLDER, slug) ?? null;
}

/**
 * The base of a public address for a church. Built from the slug we hold, never
 * from a request, so a made-up Host cannot end up in a link.
 */
export function addressFor(slug: string, otherwise: string): string {
  const host = churchHost(slug);
  return host ? `https://${host}` : otherwise;
}

/** The address a request's host names, or null when it names none. */
export function slugFromHost(headers: Headers): string | null {
  const host = headers.get("host")?.toLowerCase();
  // Auth.js writes sign-in links with the forwarded host, so it has to agree.
  const forwarded = headers.get("x-forwarded-host")?.toLowerCase();
  if (!host || (forwarded && forwarded !== host)) return null;
  // Auth.js puts this in front of the host, so anything else can name another one.
  if (!FORWARDED_SCHEME.test(headers.get("x-forwarded-proto") ?? "")) return null;

  const [before, after] = template()?.split(PLACEHOLDER) ?? [];
  if (before === undefined || after === undefined) return null;
  if (!host.startsWith(before) || !host.endsWith(after)) return null;
  const slug = host.slice(before.length, host.length - after.length);
  return SLUG_PATTERN.test(slug) ? slug : null;
}

/** Whether a request may act for this church: always, unless churches have hosts. */
export function onOwnHost(headers: Headers, slug: string): boolean {
  return !churchHostsOn() || slugFromHost(headers) === slug;
}
