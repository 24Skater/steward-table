import { POST as bulkStatus } from "@/app/api/orders/bulk-status/route";
import { afterAll, describe, expect, it, vi } from "vitest";
import { cleanUp, makeChurch, makeUser, post, raw, sessionFor } from "./two-churches";

const mocks = vi.hoisted(() => ({ session: null as unknown }));
vi.mock("@/lib/auth", () => ({ auth: async () => mocks.session }));

describe.skipIf(!process.env.DATABASE_URL)("changing many orders at once", () => {
  afterAll(cleanUp);

  it("says which orders did not change, and why", async () => {
    const church = await makeChurch();
    const { churchId } = church;
    const userId = (await makeUser("staff")).id;
    await raw.membership.create({ data: { userId, churchId, roles: ["STAFF"] } });
    mocks.session = await sessionFor(userId);
    const customer = await raw.customer.create({ data: { churchId, name: "Guest" } });
    const order = (number: number, status: "SUBMITTED" | "COMPLETED") =>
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
    const ok = await order(1, "SUBMITTED");
    const done = await order(2, "COMPLETED");

    const res = await bulkStatus(
      post("/api/orders/bulk-status", {
        orderIds: [ok.id, done.id, "gone"],
        targetStatus: "CONFIRMED",
      }),
    );
    expect(await res.json()).toEqual({
      updated: 1,
      failed: 2,
      failures: [
        "Order #2: it is completed, so it cannot be changed to confirmed.",
        "An order was not found. Reload the page.",
      ],
    });
  });
});
