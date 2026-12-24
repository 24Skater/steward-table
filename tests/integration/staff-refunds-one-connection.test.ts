import { POST as refundRoute } from "@/app/api/orders/[orderId]/refund/route";
import { afterAll, describe, expect, it, vi } from "vitest";
import { cleanUp, makeChurch, makeUser, params, post, raw, sessionFor } from "./two-churches";

const mocks = vi.hoisted(() => {
  // Before anything opens the database: a pool of one, so a query made beside a
  // transaction instead of inside it has no connection to run on.
  if (process.env.DATABASE_URL) {
    const url = new URL(process.env.DATABASE_URL);
    url.searchParams.set("connection_limit", "1");
    url.searchParams.set("pool_timeout", "3");
    process.env.DATABASE_URL = url.toString();
  }
  return { session: null as unknown };
});
vi.mock("@/lib/auth", () => ({ auth: async () => mocks.session }));
vi.mock("@/lib/notifications/email", () => ({ sendOrderNotification: vi.fn() }));
vi.mock("@/lib/stripe/client", () => ({ getStripeForChurch: async () => null }));

describe.skipIf(!process.env.DATABASE_URL)("a staff refund with one database connection", () => {
  afterAll(async () => {
    await raw.refund.deleteMany({ where: { reason: "one connection" } });
    await cleanUp();
  });

  it("checks the staff limit without asking for a second one", async () => {
    const church = await makeChurch();
    const user = await makeUser("staff");
    await raw.membership.create({
      data: { userId: user.id, churchId: church.churchId, roles: ["STAFF"] },
    });
    mocks.session = await sessionFor(user.id);
    const customer = await raw.customer.create({
      data: { churchId: church.churchId, name: "Guest" },
    });
    const order = await raw.order.create({
      data: {
        churchId: church.churchId,
        catalogId: church.catalogId,
        customerId: customer.id,
        number: 1,
        status: "COMPLETED",
        fulfillment: "PICKUP",
        channel: "ONLINE",
        currency: "USD",
        receiptLanguageVersion: 1,
        subtotal: 1000,
        total: 1000,
      },
    });

    const res = await refundRoute(
      post("/x", { amountCents: 300, expectedRefundedCents: 0, reason: "one connection" }),
      params({ orderId: order.id }),
    );

    expect(res.status).toBe(200);
  });
});
