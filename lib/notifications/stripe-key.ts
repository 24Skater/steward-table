import { db } from "@/lib/db";

const DAY = 24 * 60 * 60 * 1000;
const TYPE = "stripe_key_refused";

/** Tells administrators that guests cannot pay by card, once a day however many try. */
export async function tellStripeKeyRefused(churchId: string): Promise<void> {
  await db.$transaction(async (tx) => {
    // Guests refused at the same moment take turns, so only the first one tells.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${`${TYPE} ${churchId}`}, 0))`;
    const since = new Date(Date.now() - DAY);
    const told = await tx.notification.findFirst({
      where: { churchId, type: TYPE, createdAt: { gt: since } },
      select: { id: true },
    });
    if (told) return;
    await tx.notification.create({
      data: {
        churchId,
        type: TYPE,
        body: "Stripe refused your key, so guests cannot pay by card. Check the key in payment settings.",
        link: "/settings/payment",
      },
    });
  });
}
