import { quietQueue } from "@/lib/orders/effect-queue";
import type { SideEffectKind } from "@/lib/orders/transitions";
import { describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  email: vi.fn(),
  staff: vi.fn(),
  sms: vi.fn(),
  refund: vi.fn(),
  stock: vi.fn(),
}));
vi.mock("@/lib/db", () => ({ db: {} }));
vi.mock("@/lib/notifications/email", () => ({
  sendOrderNotification: mocks.email,
  sendStaffNewOrderEmail: mocks.staff,
}));
vi.mock("@/lib/notifications/sms", () => ({ handleSmsEffect: mocks.sms }));
vi.mock("@/lib/payments/stripe-refund", () => ({ handleStripeRefundEffect: mocks.refund }));
vi.mock("@/lib/inventory/handler", () => ({ handleInventoryEffect: mocks.stock }));

const send = (kind: SideEffectKind) =>
  quietQueue.enqueue({ kind, orderId: "o", idempotencyKey: kind });

describe("an order over a message limit", () => {
  it("still refunds, moves stock and tells the staff; only the guest hears nothing", async () => {
    await send("stripe.refund");
    await send("inventory.reserve");
    await send("inventory.restock");
    await send("notify.staff_new_order");
    await send("email.order_confirmation");
    await send("email.order_canceled");
    await send("sms.order_confirmation");

    expect(mocks.refund).toHaveBeenCalledWith("o");
    expect(mocks.stock).toHaveBeenCalledTimes(2);
    expect(mocks.staff).toHaveBeenCalledWith("o");
    expect(mocks.email).not.toHaveBeenCalled();
    expect(mocks.sms).not.toHaveBeenCalled();
  });
});
