import { db } from "@/lib/db";
import type { SideEffect } from "@/lib/orders/transitions";

/**
 * Handle inventory-related side effects from order state transitions.
 * All failures are best-effort — errors are caught and logged, never thrown.
 */
export async function handleInventoryEffect(effect: SideEffect): Promise<void> {
  try {
    switch (effect.kind) {
      case "inventory.reserve":
        await handleReserve(effect.orderId);
        break;
      case "inventory.restock":
        await handleRestock(effect.orderId);
        break;
      case "inventory.confirm":
        // No-op — reservation was done at submit time
        break;
      default:
        // Not an inventory effect
        break;
    }
  } catch (err) {
    // Side effects are best-effort — never block order flow
    console.error("[inventory] handleInventoryEffect failed", {
      kind: effect.kind,
      orderId: effect.orderId,
      err,
    });
  }
}

type Tx = Parameters<Parameters<typeof db.$transaction>[0]>[0];

interface Stock {
  id: string;
  itemId: string;
  quantityOnHand: number;
  lowStockThreshold: number | null;
  trackingEnabled: boolean;
}

/** Holds the order still, so that a cancel and its reservation cannot miss each other. */
async function lockOrder(tx: Tx, orderId: string) {
  const [order] = await tx.$queryRaw<{ churchId: string; status: string }[]>`
    SELECT "churchId", status::text AS status FROM orders WHERE id = ${orderId} FOR UPDATE`;
  return order;
}

async function handleReserve(orderId: string): Promise<void> {
  await db.$transaction(async (tx) => {
    const order = await lockOrder(tx, orderId);
    if (!order || order.status === "CANCELED" || order.status === "REFUNDED") return;

    const lines = await tx.orderItem.findMany({
      where: { orderId },
      select: { itemId: true, itemName: true, quantity: true },
    });
    const wanted = new Map<string, { itemName: string; quantity: number }>();
    for (const { itemId, itemName, quantity } of lines) {
      if (!itemId) continue;
      const total = (wanted.get(itemId)?.quantity ?? 0) + quantity;
      wanted.set(itemId, { itemName, quantity: total });
    }

    // Locked in one order by every caller, so that two orders cannot deadlock.
    const stocks = await tx.$queryRaw<Stock[]>`
      SELECT id, "itemId", "quantityOnHand", "lowStockThreshold", "trackingEnabled"
      FROM inventory_items
      WHERE "churchId" = ${order.churchId} AND "itemId" = ANY(${[...wanted.keys()]})
        AND "deletedAt" IS NULL
      ORDER BY id FOR UPDATE`;

    for (const stock of stocks) {
      const line = wanted.get(stock.itemId);
      if (!line || !stock.trackingEnabled) continue;
      await take(tx, stock, { orderId, churchId: order.churchId, ...line });
    }
  });
}

async function take(
  tx: Tx,
  stock: Stock,
  line: { orderId: string; churchId: string; itemName: string; quantity: number },
): Promise<void> {
  const { orderId } = line;
  if (await tx.stockMovement.count({ where: { orderId, inventoryItemId: stock.id } })) return;

  // What was there to take, so that a cancel gives back no more than that.
  const taken = Math.min(line.quantity, Math.max(stock.quantityOnHand, 0));
  const left = stock.quantityOnHand - taken;
  await tx.inventoryItem.update({ where: { id: stock.id }, data: { quantityOnHand: left } });
  await tx.stockMovement.create({
    data: {
      inventoryItemId: stock.id,
      kind: "ORDER_DECREMENT",
      delta: -taken,
      orderId,
      reason: "Order submitted",
    },
  });

  const threshold = stock.lowStockThreshold;
  if (threshold !== null && stock.quantityOnHand > threshold && left <= threshold) {
    await tx.notification.create({
      data: {
        churchId: line.churchId,
        type: "low_stock",
        body: `"${line.itemName}" stock is running low (${left} remaining)`,
        link: "/inventory",
      },
    });
  }
}

/** Gives back what this order's movements still hold: nothing, if it reserved nothing. */
async function handleRestock(orderId: string): Promise<void> {
  await db.$transaction(async (tx) => {
    if (!(await lockOrder(tx, orderId))) return;

    const held = await tx.stockMovement.groupBy({
      by: ["inventoryItemId"],
      where: { orderId },
      _sum: { delta: true },
      orderBy: { inventoryItemId: "asc" },
    });

    for (const { inventoryItemId, _sum } of held) {
      const back = -(_sum.delta ?? 0);
      if (back <= 0) continue;
      // A deleted record does not move.
      const { count } = await tx.inventoryItem.updateMany({
        where: { id: inventoryItemId, deletedAt: null },
        data: { quantityOnHand: { increment: back } },
      });
      if (count === 0) continue;
      await tx.stockMovement.create({
        data: {
          inventoryItemId,
          kind: "REFUND_INCREMENT",
          delta: back,
          orderId,
          reason: "Order canceled or refunded",
        },
      });
    }
  });
}
