/** An order saved but not yet sent on, and the requests that find it that way. */

import { POST as guestOrder } from "@/app/api/storefront/orders/route";
import { POST as stripeCheckout } from "@/app/api/storefront/stripe/checkout/route";
import Stripe from "stripe";
import { afterAll, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { type Church, cleanUp, makeChurch, post, raw } from "./two-churches";

const mocks = vi.hoisted(() => ({ failing: false, checkout: vi.fn() }));
vi.mock("@/lib/orders/transitions", async (actual) => {
  const real = await actual<typeof import("@/lib/orders/transitions")>();
  const transition: typeof real.transition = async (...args) => {
    if (mocks.failing) throw new Error("database gone");
    return real.transition(...args);
  };
  return { ...real, transition };
});
// No test here reaches Stripe.
vi.mock("@/lib/stripe/client", () => ({
  getStripeForChurch: async () => ({ checkout: { sessions: { create: mocks.checkout } } }),
  getStripeWebhookSecret: async () => "whsec_test",
}));

let church: Church;
const address = { line1: "1 St", city: "T", region: "R", postalCode: "00000", country: "US" };

beforeAll(async () => {
  church = await makeChurch();
  // Stands in for the address failing to save, however it is written.
  await raw.$executeRaw`CREATE OR REPLACE FUNCTION refuse_address() RETURNS trigger AS $$
    BEGIN IF NEW."recipientName" = 'Fails' THEN RAISE EXCEPTION 'no address'; END IF;
    RETURN NEW; END $$ LANGUAGE plpgsql`;
  await raw.$executeRaw`CREATE OR REPLACE TRIGGER refuse_address BEFORE INSERT ON delivery_info
    FOR EACH ROW EXECUTE FUNCTION refuse_address()`;
});
afterAll(async () => {
  await raw.$executeRaw`DROP TRIGGER IF EXISTS refuse_address ON delivery_info`;
  await cleanUp();
});
beforeEach(() => {
  mocks.failing = false;
  mocks.checkout.mockReset().mockResolvedValue({ id: "cs_half", url: "https://pay.test/h" });
});

function body(key: string, extra: Record<string, unknown> = {}) {
  const { slug, itemId, catalogId, zoneId } = church;
  return {
    churchSlug: slug,
    customerName: "Guest",
    paymentMethod: "cash",
    fulfillment: "DELIVERY",
    zoneId,
    deliveryAddress: address,
    items: [{ itemId, catalogId, itemName: "Plate", quantity: 1, modifiers: [] }],
    expectedTotal: 1300,
    clientRequestId: key,
    ...extra,
  };
}

const order = (sent: unknown) => guestOrder(post("/api/storefront/orders", sent));
const checkout = (sent: unknown) => stripeCheckout(post("/api/storefront/stripe/checkout", sent));
const saved = (clientRequestId: string) =>
  raw.order.findFirst({
    where: { churchId: church.churchId, clientRequestId },
    include: { deliveryInfo: true, events: true, payments: true },
  });

it.each([
  ["cash", order],
  ["card", checkout],
])("saves no %s order without its delivery address", async (name, send) => {
  const sent = body(`no-address-${name}`, { customerName: "Fails" });
  await expect(send(sent)).rejects.toThrow();
  expect(await saved(sent.clientRequestId)).toBeNull();
});

it("sends a half-placed order to the kitchen when it is asked for again, once", async () => {
  const stock = await raw.inventoryItem.create({
    data: { churchId: church.churchId, itemId: church.itemId, quantityOnHand: 5 },
  });
  mocks.failing = true;
  await expect(order(body("half"))).rejects.toThrow("database gone");
  const left = await saved("half");
  expect(left?.status).toBe("DRAFT");
  expect(left?.deliveryInfo?.line1).toBe("1 St");
  mocks.failing = false;

  const both = await Promise.all([order(body("half")), order(body("half"))]);

  expect(both.map((res) => res.status)).toEqual([201, 201]);
  const after = await saved("half");
  expect(after?.status).toBe("SUBMITTED");
  expect(after?.events.filter((e) => e.toStatus === "SUBMITTED")).toHaveLength(1);
  await vi.waitFor(async () =>
    expect(await raw.stockMovement.count({ where: { inventoryItemId: stock.id } })).toBe(1),
  );
  await raw.inventoryItem.delete({ where: { id: stock.id } });
});

it("finishes a half-placed free order instead of asking Stripe for nothing", async () => {
  await raw.item.update({ where: { id: church.itemId }, data: { defaultPrice: 0 } });
  const free = body("free-half", { fulfillment: "PICKUP", expectedTotal: 0 });
  mocks.failing = true;
  await expect(checkout(free)).rejects.toThrow("database gone");
  mocks.failing = false;

  expect((await checkout(free)).status).toBe(200);
  expect(mocks.checkout).not.toHaveBeenCalled();
  expect((await saved("free-half"))?.status).toBe("SUBMITTED");
  await raw.item.update({ where: { id: church.itemId }, data: { defaultPrice: 1000 } });
});

it("still answers when the refused order cannot be given up", async () => {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  mocks.checkout.mockRejectedValueOnce(
    new Stripe.errors.StripeAuthenticationError({ type: "api_error", message: "revoked" }),
  );
  mocks.failing = true;

  const res = await checkout(body("stuck", { fulfillment: "PICKUP", expectedTotal: 1000 }));

  expect(res.status).toBe(409);
  expect((await saved("stuck"))?.status).toBe("DRAFT");
  expect(log).toHaveBeenCalledWith(expect.stringContaining("give up"), expect.anything());
  log.mockRestore();
});

it("does not call a canceled order, or one waiting for a card, placed", async () => {
  await order(body("gone"));
  await raw.order.updateMany({
    where: { churchId: church.churchId, clientRequestId: "gone" },
    data: { status: "CANCELED" },
  });
  const gone = await order(body("gone"));
  expect(gone.status).toBe(409);
  expect((await gone.json()).error).toContain("canceled");

  expect((await checkout(body("card"))).status).toBe(200);
  const card = await order(body("card"));
  expect(card.status).toBe(409);
  expect((await saved("card"))?.status).toBe("DRAFT");
});
