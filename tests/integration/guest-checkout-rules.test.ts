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

it("makes one order of a request sent twice, even at once for the last place", async () => {
  await accept(true, false);
  await raw.churchSettings.update({
    where: { churchId: church.churchId },
    data: { brandTokens: { maxOrdersPerSlot: 1 } },
  });
  const day = new Date(Date.now() + 2 * 86_400_000).toISOString().slice(0, 10);
  const sent = { paymentMethod: "cash", scheduledFor: `${day}T12:00:00`, clientRequestId: "g-1" };

  const both = await Promise.all([order(sent), order(sent)]);
  const all = [...both, await order(sent)];

  expect(all.map((res) => res.status)).toEqual([201, 201, 201]);
  const ids = await Promise.all(all.map(async (res) => (await res.json()).orderId));
  expect(new Set(ids).size).toBe(1);
  const { churchId } = church;
  expect(await raw.order.count({ where: { churchId, clientRequestId: "g-1" } })).toBe(1);
  // Someone else's request for that time is still refused.
  expect((await order({ ...sent, clientRequestId: "g-2" })).status).toBe(422);
});

it("holds a request that names no way of paying to a card-only church", async () => {
  await accept(false, false);
  for (const provider of ["stripe", "stripe_webhook"]) {
    await raw.apiKey.create({
      data: { churchId: church.churchId, provider, label: provider, encrypted: Buffer.from("x") },
    });
  }
  expect((await order()).status).toBe(422);
  expect((await order({ paymentMethod: "pay_on_pickup" })).status).toBe(422);
});
