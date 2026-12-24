import type { Prisma } from "@prisma/client";

/**
 * What a guest typed for one order. Anybody can type somebody else's phone
 * number, so it is kept with the order's payment and never written over the
 * customer it matched.
 */
export interface OrderContact {
  contactEmail?: string;
  contactName?: string;
  smsOptIn?: boolean;
}

export function orderContact(typed: {
  customerName: string;
  email?: string | null;
  smsOptIn?: boolean;
}): OrderContact {
  const email = typed.email?.trim();
  const name = typed.customerName?.trim();
  return {
    ...(email ? { contactEmail: email } : {}),
    ...(name ? { contactName: name } : {}),
    ...(typed.smsOptIn ? { smsOptIn: true } : {}),
  };
}

export function contactOf(payments: { metadata: Prisma.JsonValue }[] | undefined): OrderContact {
  return Object.assign({}, ...(payments ?? []).map((p) => p.metadata ?? {}));
}
