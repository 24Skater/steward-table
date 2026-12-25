import { db } from "@/lib/db";
import type { ChurchPayments } from "@/lib/orders/payment-methods";

/** The ways of paying a church has switched on. */
export async function churchPayments(churchId: string): Promise<ChurchPayments> {
  const [settings, keys] = await Promise.all([
    db.churchSettings.findFirst({
      where: { churchId },
      select: { acceptCash: true, acceptZelle: true },
    }),
    db.apiKey.findMany({
      where: { churchId, provider: { in: ["stripe", "stripe_webhook"] }, deletedAt: null },
      select: { provider: true, encrypted: true },
    }),
  ]);
  // Without the webhook secret a payment is taken but never reaches the order.
  const saved = new Set(keys.filter((k) => k.encrypted.length > 0).map((k) => k.provider));
  return {
    stripeEnabled: saved.has("stripe") && saved.has("stripe_webhook"),
    acceptCash: settings?.acceptCash ?? true,
    acceptZelle: settings?.acceptZelle ?? true,
  };
}
