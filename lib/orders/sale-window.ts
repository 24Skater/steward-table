/** When an open sale takes guest orders. Safe to import in the browser. */

type Time = Date | string | null | undefined;

export const saleHasClosed = (closesAt: Time, now = new Date()) =>
  !!closesAt && new Date(closesAt) <= now;

export const saleNotYetOpen = (opensAt: Time, now = new Date()) =>
  !!opensAt && new Date(opensAt) > now;

/** The same two conditions, as a catalog filter. */
export function takingOrders(now = new Date()) {
  return {
    status: "OPEN" as const,
    AND: [
      { OR: [{ opensAt: null }, { opensAt: { lte: now } }] },
      { OR: [{ closesAt: null }, { closesAt: { gt: now } }] },
    ],
  };
}

/** For staff, wherever a sale can be opened. */
export const CLOSED_WARNING =
  "The closing time has passed, so guests cannot order even when this is open. Change or clear the closing time.";
