import { POST as bulkStatus } from "@/app/api/orders/bulk-status/route";
import type { OrderStatus } from "@prisma/client";
import { afterAll, describe, expect, it, vi } from "vitest";
import { cleanUp, makeChurch, makeUser, post, raw, sessionFor } from "./two-churches";

const mocks = vi.hoisted(() => ({ session: null as unknown, close: vi.fn() }));
vi.mock("@/lib/auth", () => ({ auth: async () => mocks.session }));
vi.mock("@/lib/payments/close-payment-page", () => ({ closePaymentPage: mocks.close }));

describe.skipIf(!process.env.DATABASE_URL)("changing many orders at once", () => {
  afterAll(cleanUp);

  async function staffChurch() {
    const church = await makeChurch();
    const { churchId } = church;
    const userId = (await makeUser("staff")).id;
    await raw.membership.create({ data: { userId, churchId, roles: ["STAFF"] } });
    mocks.session = await sessionFor(userId);
    const customer = await raw.customer.create({ data: { churchId, name: "Guest" } });
    return (number: number, status: OrderStatus) =>
      raw.order.create({
        data: {
          churchId,
          customerId: customer.id,
          number,
          status,
          catalogId: church.catalogId,
          channel: "ONLINE",
          currency: "USD",
          receiptLanguageVersion: 1,
          fulfillment: "PICKUP",
          subtotal: 1000,
          total: 1000,
        },
      });
  }

  const change = async (orderIds: string[], targetStatus: OrderStatus) =>
    (await bulkStatus(post("/api/orders/bulk-status", { orderIds, targetStatus }))).json();

  it("says which orders did not change, and why", async () => {
    const order = await staffChurch();
    const ok = await order(1, "SUBMITTED");
    const done = await order(2, "COMPLETED");

    expect(await change([ok.id, done.id, "gone"], "CONFIRMED")).toEqual({
      updated: 1,
      failed: 2,
      failures: [
        "Order #2: it is completed, so it cannot be changed to confirmed.",
        "An order was not found. Reload the page.",
      ],
    });
  });

  it("names the status an order has now, not the one read before the others", async () => {
    const order = await staffChurch();
    const first = await order(1, "SUBMITTED");
    const second = await order(2, "SUBMITTED");
    // Somebody else moves the second order while the first is being canceled.
    mocks.close.mockImplementationOnce(async () => {
      await raw.order.update({ where: { id: second.id }, data: { status: "CONFIRMED" } });
    });

    expect(await change([first.id, second.id], "CANCELED")).toMatchObject({
      failures: ["Order #2: it is now confirmed. Reload the page and try again."],
    });
  });

  it("says when the role may not cancel it", async () => {
    const order = await staffChurch();
    const cooking = await order(1, "IN_KITCHEN");
    expect(await change([cooking.id], "CANCELED")).toMatchObject({
      failures: ["Order #1: your role cannot cancel it now. Ask an administrator."],
    });
  });

  it("says to check the order after an unexpected error", async () => {
    const order = await staffChurch();
    const one = await order(1, "SUBMITTED");
    mocks.close.mockRejectedValueOnce(new Error("Stripe is down"));
    const log = vi.spyOn(console, "error").mockImplementationOnce(() => {});

    expect(await change([one.id], "CANCELED")).toMatchObject({
      failures: ["Order #1: something went wrong. Reload the page and check it."],
    });
    log.mockRestore();
  });
});
