import { refundSummary } from "@/lib/payments/refund-summary";
import { describe, expect, it } from "vitest";

const card = { id: "p1", status: "PARTIALLY_REFUNDED", amount: 1000 };
const row = (status: string, amount: number, paymentId: string | null = "p1", id = status) => ({
  id,
  paymentId,
  amount,
  status,
});

describe("what the order page says about refunds", () => {
  it("shows what was refunded and what is left", () => {
    expect(refundSummary(1000, card, [row("COMPLETED", 300)])).toEqual({
      refunded: 300,
      recorded: 300,
      left: 700,
      pending: null,
      refused: null,
    });
  });

  it("does not count a refused or unconfirmed refund as refunded", () => {
    expect(refundSummary(1000, card, [row("FAILED", 1000)])).toMatchObject({
      refunded: 0,
      left: 1000,
      refused: 1000,
    });
    expect(refundSummary(1000, card, [row("PENDING", 400)])).toMatchObject({
      refunded: 0,
      recorded: 400,
      left: 600,
      pending: { id: "PENDING", amount: 400 },
    });
  });

  it("forgets a refusal once a later refund goes through, and ignores rows of no payment", () => {
    const rows = [row("FAILED", 500), row("COMPLETED", 500), row("COMPLETED", 1000, null, "old")];
    expect(refundSummary(1000, card, rows)).toMatchObject({ refunded: 500, refused: null });
  });

  it("does not speak of a refusal once nothing is left", () => {
    expect(
      refundSummary(1000, { ...card, status: "REFUNDED" }, [row("FAILED", 500)]),
    ).toMatchObject({ left: 0, refused: null });
  });

  it("shows everything refunded for a payment that was returned in full", () => {
    expect(refundSummary(1000, { ...card, status: "REFUNDED" }, [])).toMatchObject({
      refunded: 1000,
      left: 0,
    });
  });
});
