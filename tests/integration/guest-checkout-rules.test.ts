import { POST as guestOrder } from "@/app/api/storefront/orders/route";
import { paymentChoices } from "@/lib/orders/payment-methods";
import { afterAll, beforeAll, expect, it } from "vitest";
import { type Church, cleanUp, makeChurch, post, raw } from "./two-churches";

let church: Church;

beforeAll(async () => {
  church = await makeChurch();
});
afterAll(cleanUp);

const accept = (acceptCash: boolean, acceptZelle: boolean) =>
  raw.churchSettings.update({
    where: { churchId: church.churchId },
    data: { acceptCash, acceptZelle },
  });

function order(extra: Record<string, unknown> = {}) {
  const { slug, itemId, catalogId } = church;
  return guestOrder(
    post("/api/storefront/orders", {
      churchSlug: slug,
      customerName: "Guest",
      items: [{ itemId, catalogId, itemName: "Plate", quantity: 1, modifiers: [] }],
      expectedTotal: 1000,
      ...extra,
    }),
  );
}

it("starts checkout on a way to pay that the church offers", () => {
  const offers = (stripeEnabled: boolean, acceptCash: boolean, acceptZelle: boolean) =>
    paymentChoices({ stripeEnabled, acceptCash, acceptZelle });
  expect(offers(true, true, true)).toEqual(["cash", "pay_online", "zelle"]);
  expect(offers(true, false, false)).toEqual(["pay_online"]);
  expect(offers(false, false, true)).toEqual(["zelle"]);
  expect(offers(false, false, false)).toEqual(["pay_on_pickup"]);
});

it("refuses a way to pay the church switched off, and saves no order", async () => {
  await accept(false, true);
  const before = await raw.order.count({ where: { churchId: church.churchId } });
  for (const paymentMethod of ["cash", "pay_on_pickup", undefined]) {
    const res = await order({ paymentMethod });
    expect(res.status).toBe(422);
    expect((await res.json()).error).toContain("choose another");
  }
  expect(await raw.order.count({ where: { churchId: church.churchId } })).toBe(before);
  expect((await order({ paymentMethod: "zelle" })).status).toBe(201);

  await accept(true, false);
  expect((await order({ paymentMethod: "zelle" })).status).toBe(422);
  expect((await order({ paymentMethod: "cash" })).status).toBe(201);
  // Paying at the counter, as callers that name no method always have.
  expect((await order()).status).toBe(201);
});

it("takes pay on pickup when the church offers no other way", async () => {
  await accept(false, false);
  expect((await order({ paymentMethod: "pay_on_pickup" })).status).toBe(201);
});
