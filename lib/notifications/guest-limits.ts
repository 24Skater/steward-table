import { type Limit, clientAddress, hashed, withinLimits } from "@/lib/rate-limit";

// An hour's worth. A client is generous: a whole church lobby can share one.
const PER_CLIENT = 60;
const PER_RECIPIENT = 5;
const PER_CHURCH = 300;

/**
 * Whether a request from the public may send messages about its order. On no,
 * the order is kept and nothing is sent.
 */
export async function mayMessageGuest(
  headers: Headers,
  churchId: string,
  to: { email?: string | null; phone?: string | null },
): Promise<boolean> {
  const client = clientAddress(headers);
  const email = to.email?.trim().toLowerCase();
  // The last ten digits: a country code must not make it another number.
  const phone = to.phone?.replace(/\D/g, "").slice(-10);
  const limits: Limit[] = [];
  if (client) limits.push([`client:${hashed(client)}`, PER_CLIENT]);
  if (email) limits.push([`to:${hashed(email)}`, PER_RECIPIENT]);
  if (phone) limits.push([`to:${hashed(phone)}`, PER_RECIPIENT]);
  try {
    // The church last and apart, so that whoever is already refused cannot use it up.
    const allowed =
      (await withinLimits(limits)) && (await withinLimits([[`church:${churchId}`, PER_CHURCH]]));
    if (!allowed) console.warn("[guest-limits] over a limit; guest not messaged", { churchId });
    return allowed;
  } catch (err) {
    // A broken counter must not silence every receipt.
    console.error("[guest-limits] could not count; sending", err);
    return true;
  }
}
