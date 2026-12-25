import { db } from "@/lib/db";
import { isUniqueViolation } from "@/lib/orders/placed-before";

/**
 * The customer an order is for: by phone, then by email, or else a new one. Anybody can
 * type somebody else's, so a match is used as it is and never written over (see
 * order-contact.ts).
 */
export async function findOrCreateCustomer(
  churchId: string,
  typed: {
    customerName: string;
    phone?: string | null;
    email?: string | null;
    smsOptIn?: boolean;
  },
): Promise<string> {
  const phoneNormalized = typed.phone?.replace(/\D/g, "") || null;
  const email = typed.email?.trim() || null;
  const emailNormalized = email?.toLowerCase() ?? null;

  const find = async (where: { phoneNormalized: string } | { emailNormalized: string }) =>
    (await db.customer.findFirst({ where: { churchId, ...where }, select: { id: true } }))?.id;
  const match = async () =>
    (phoneNormalized ? await find({ phoneNormalized }) : undefined) ??
    (emailNormalized ? await find({ emailNormalized }) : undefined);

  const existing = await match();
  if (existing) return existing;
  try {
    const created = await db.customer.create({
      data: {
        churchId,
        name: typed.customerName.trim(),
        phone: phoneNormalized ? typed.phone : null,
        phoneNormalized,
        email,
        emailNormalized,
        smsOptIn: !!phoneNormalized && !!typed.smsOptIn,
      },
      select: { id: true },
    });
    return created.id;
  } catch (err) {
    // Somebody with this phone or email was saved in the moment since we looked.
    const winner = isUniqueViolation(err) ? await match() : undefined;
    if (winner) return winner;
    throw err;
  }
}
