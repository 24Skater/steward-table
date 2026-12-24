export interface RefundSummary {
  /** Cents that went back for certain. */
  refunded: number;
  /** Cents written down as refunded or being refunded; sent back with the next request. */
  recorded: number;
  left: number;
  pending: { id: string; amount: number } | null;
  /** The amount of the latest refund, when Stripe refused it. */
  refused: number | null;
}

/** `refunds` oldest first. Pass no payment when none was taken. */
export function refundSummary(
  orderTotal: number,
  payment: { id: string; status: string; amount: number } | null,
  refunds: ReadonlyArray<{
    id: string;
    paymentId: string | null;
    amount: number;
    status: string;
  }>,
): RefundSummary {
  const mine = refunds.filter((r) => r.paymentId === (payment?.id ?? null));
  const sum = (status: string) =>
    mine.filter((r) => r.status === status).reduce((total, r) => total + r.amount, 0);
  const completed = sum("COMPLETED");
  const recorded = completed + sum("PENDING");
  const paid = payment?.amount ?? orderTotal;
  const allBack = payment?.status === "REFUNDED";
  const waiting = mine.find((r) => r.status === "PENDING");
  const latest = mine.at(-1);
  const left = allBack ? 0 : Math.max(0, paid - recorded);
  return {
    refunded: allBack ? paid : completed,
    recorded,
    left,
    pending: waiting ? { id: waiting.id, amount: waiting.amount } : null,
    refused: left > 0 && latest?.status === "FAILED" ? latest.amount : null,
  };
}
