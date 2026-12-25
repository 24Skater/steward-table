export type PaymentChoice = "pay_online" | "pay_on_pickup" | "cash" | "zelle";

export interface ChurchPayments {
  stripeEnabled: boolean;
  acceptCash: boolean;
  acceptZelle: boolean;
}

/** What checkout offers, the one it starts on first. */
export function paymentChoices(payments: ChurchPayments): PaymentChoice[] {
  const choices: PaymentChoice[] = [];
  if (payments.acceptCash) choices.push("cash");
  if (payments.stripeEnabled) choices.push("pay_online");
  if (payments.acceptZelle) choices.push("zelle");
  return choices.length > 0 ? choices : ["pay_on_pickup"];
}

/** Whether an order may be placed this way without paying online first. */
export function takesAtCounter(method: string | undefined, payments: ChurchPayments): boolean {
  if (method === "zelle") return payments.acceptZelle;
  if (method === "cash") return payments.acceptCash;
  // Recorded as "pay on pickup": the counter, open while cash is or nothing else is.
  return payments.acceptCash || paymentChoices(payments)[0] === "pay_on_pickup";
}
