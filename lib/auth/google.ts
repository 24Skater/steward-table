import { churchHostsOn } from "@/lib/platform/church-host";

/**
 * Whether a Google sign-in can finish here. Google takes no wildcard callback
 * address, so it is not offered where each church has a host of its own.
 */
export function isGoogleOffered(): boolean {
  const env = process.env;
  // Auth.js reads its own names when ours are unset.
  const id = env.GOOGLE_CLIENT_ID ?? env.AUTH_GOOGLE_ID;
  const secret = env.GOOGLE_CLIENT_SECRET ?? env.AUTH_GOOGLE_SECRET;
  return Boolean(id && secret) && !churchHostsOn();
}
