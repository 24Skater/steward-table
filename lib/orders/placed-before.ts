import { db } from "@/lib/db";

/** The order an earlier copy of this same request saved, if one did. */
export async function placedBefore(churchId: string, clientRequestId: string | null | undefined) {
  if (!clientRequestId) return null;
  const order = await db.order.findFirst({
    where: { churchId, clientRequestId },
    select: {
      id: true,
      number: true,
      status: true,
      payments: { where: { method: "STRIPE_CARD" }, select: { id: true } },
    },
  });
  return order && { ...order, byCard: order.payments.length > 0 };
}

/** By code or by message: $extends can rewrap Prisma's errors. */
export const isUniqueViolation = (err: unknown) =>
  (err as { code?: string })?.code === "P2002" ||
  (err instanceof Error && err.message.includes("P2002"));
