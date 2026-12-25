import { handleInventoryEffect } from "@/lib/inventory/handler";
import { effectQueue } from "@/lib/orders/effect-queue";
import { transition } from "@/lib/orders/transitions";
import type { OrderStatus } from "@prisma/client";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { type Church, cleanUp, makeChurch, raw } from "./two-churches";

let church: Church;
let number = 0;

beforeAll(async () => {
  church = await makeChurch();
});
afterAll(cleanUp);

/** A fresh dish with stock counted, so that no test sees another's. */
async function dish(onHand: number, extra: { trackingEnabled?: boolean; low?: number } = {}) {
  const { churchId } = church;
  const item = await raw.item.create({
    data: { churchId, name: `Dish ${++number}`, defaultPrice: 500 },
  });
  await raw.inventoryItem.create({
    data: {
      churchId,
      itemId: item.id,
      quantityOnHand: onHand,
      trackingEnabled: extra.trackingEnabled,
      lowStockThreshold: extra.low,
    },
  });
  return item.id;
}

async function order(lines: [string, number][], status: OrderStatus = "SUBMITTED") {
  const { churchId, catalogId } = church;
  const customer = await raw.customer.create({ data: { churchId, name: "Guest" } });
  const created = await raw.order.create({
    data: {
      churchId,
      catalogId,
      customerId: customer.id,
      number: ++number,
      channel: "ONLINE",
      fulfillment: "PICKUP",
      status,
      currency: "USD",
      subtotal: 500,
      total: 500,
      receiptLanguageVersion: 1,
      items: {
        create: lines.map(([itemId, quantity]) => ({
          itemId,
          itemName: "Dish",
          quantity,
          unitPrice: 500,
          modifierSnapshot: [],
          subtotal: 500,
          total: 500,
        })),
      },
    },
  });
  return created.id;
}

const effect = (kind: "inventory.reserve" | "inventory.restock", orderId: string) =>
  handleInventoryEffect({ kind, orderId, idempotencyKey: `${orderId}:${kind}` });
const reserve = (id: string) => effect("inventory.reserve", id);
const restock = (id: string) => effect("inventory.restock", id);
const onHand = async (itemId: string) =>
  (await raw.inventoryItem.findUniqueOrThrow({ where: { itemId } })).quantityOnHand;

it("takes what was ordered, once, however often the event comes", async () => {
  const id = await dish(10);
  const placed = await order([
    [id, 2],
    [id, 1],
  ]);
  await Promise.all([reserve(placed), reserve(placed)]);
  await reserve(placed);
  expect(await onHand(id)).toBe(7);
});

it("gives back what a canceled order took, once", async () => {
  const id = await dish(10);
  const placed = await order([[id, 3]]);
  await reserve(placed);
  await Promise.all([restock(placed), restock(placed)]);
  await restock(placed);
  expect(await onHand(id)).toBe(10);
  // One taking and one giving back: a repeat leaves no trace.
  expect(await raw.stockMovement.count({ where: { orderId: placed } })).toBe(2);
});

it("gives back only what there was to take when two orders want the last one", async () => {
  const id = await dish(1);
  const first = await order([[id, 1]]);
  const second = await order([[id, 1]]);
  await Promise.all([reserve(first), reserve(second)]);
  expect(await onHand(id)).toBe(0);
  await restock(first);
  await restock(second);
  expect(await onHand(id)).toBe(1);
});

it("gives nothing back for an order that reserved nothing", async () => {
  const id = await dish(5);
  const before = await order([[id, 2]]);
  await restock(before);
  expect(await onHand(id)).toBe(5);
});

it("takes nothing for an order canceled before its stock was taken", async () => {
  const id = await dish(5);
  const gone = await order([[id, 2]], "CANCELED");
  await reserve(gone);
  expect(await onHand(id)).toBe(5);
});

it("leaves a dish that does not track stock alone", async () => {
  const id = await dish(5, { trackingEnabled: false });
  const placed = await order([[id, 2]]);
  await reserve(placed);
  expect(await onHand(id)).toBe(5);
  await restock(placed);
  expect(await onHand(id)).toBe(5);
});

it("says stock is low when it gets low, not at every order after", async () => {
  const id = await dish(3, { low: 2 });
  const where = { churchId: church.churchId, type: "low_stock" };
  await raw.notification.deleteMany({ where });
  await reserve(await order([[id, 1]]));
  await reserve(await order([[id, 1]]));
  expect(await raw.notification.count({ where })).toBe(1);
});

it("moves stock as an order is placed and then canceled", async () => {
  const id = await dish(4);
  const placed = await order([[id, 3]], "DRAFT");
  await transition(placed, "SUBMITTED", { queue: effectQueue });
  await vi.waitFor(async () => expect(await onHand(id)).toBe(1));
  await transition(placed, "CANCELED", { queue: effectQueue });
  await vi.waitFor(async () => expect(await onHand(id)).toBe(4));
});

it("moves nothing for a stock record that was deleted", async () => {
  const id = await dish(5);
  const before = await order([[id, 2]]);
  await reserve(before);
  await raw.inventoryItem.update({ where: { itemId: id }, data: { deletedAt: new Date() } });

  await restock(before);
  await reserve(await order([[id, 1]]));

  expect(await onHand(id)).toBe(3);
});

it.each([
  ["SUBMITTED", "CANCELED", 4],
  ["CONFIRMED", "CANCELED", 4],
  ["CONFIRMED", "REFUNDED", 4],
  ["IN_KITCHEN", "CANCELED", 1],
  ["READY", "REFUNDED", 1],
  ["COMPLETED", "REFUNDED", 1],
] as const)("leaves %s -> %s with %i of four", async (from, to, left) => {
  const id = await dish(4);
  const placed = await order([[id, 3]]);
  await reserve(placed);
  await raw.order.update({ where: { id: placed }, data: { status: from } });
  const done: Promise<unknown>[] = [];
  await transition(placed, to, {
    queue: {
      enqueue: async (effect) => {
        if (effect.kind === "inventory.restock") done.push(handleInventoryEffect(effect));
      },
    },
  });
  await Promise.all(done);
  expect(await onHand(id)).toBe(left);
});
