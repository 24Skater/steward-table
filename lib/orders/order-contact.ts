import type { Prisma } from "@prisma/client";

/**
 * What a guest typed for one order. Anybody can type somebody else's phone
 * number, so it is kept with the order's payment and never written over the
 * customer it matched.
 */
export interface OrderContact {
  contactEmail?: string;
  contactName?: string;
  contactPhone?: string;
  smsOptIn?: boolean;
}

export function orderContact(typed: {
  customerName: string;
  email?: string | null;
  phone?: string | null;
  smsOptIn?: boolean;
}): OrderContact {
  const phone = typed.phone?.trim();
  const email = typed.email?.trim();
  const name = typed.customerName?.trim();
  return {
    ...(email ? { contactEmail: email } : {}),
    ...(name ? { contactName: name } : {}),
    ...(phone ? { contactPhone: phone } : {}),
    // Consent is for the number typed with it, not one already stored for this email.
    ...(phone && typed.smsOptIn ? { smsOptIn: true } : {}),
  };
}

export function contactOf(payments: { metadata: Prisma.JsonValue }[] | undefined): OrderContact {
  return Object.assign({}, ...(payments ?? []).map((p) => p.metadata ?? {}));
}

/**
 * The name, email and phone an order goes by. With a typed name, only what was typed with it:
 * the stored email and number may be somebody else's. Older orders have nothing typed.
 */
export function contactFor(
  customer: { name: string; email?: string | null; phone?: string | null },
  payments: { metadata: Prisma.JsonValue }[] | undefined,
) {
  const typed = contactOf(payments);
  const stored = typed.contactName ? undefined : customer;
  return {
    name: typed.contactName ?? customer.name,
    email: typed.contactEmail ?? stored?.email ?? null,
    phone: typed.contactPhone ?? stored?.phone ?? null,
  };
}
