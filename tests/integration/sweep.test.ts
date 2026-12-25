import { GET as sweep } from "@/app/api/cron/no-show-sweep/route";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { type Church, cleanUp, makeChurch, raw } from "./two-churches";

const mocks = vi.hoisted(() => ({
  effects: [] as { orderId: string; kind: string }[],
  quiet: [] as { orderId: string; kind: string }[],
  onQuiet: undefined as ((orderId: string) => Promise<void>) | undefined,
  churches: new Set<string>(),
  refund: vi.fn(),
}));
vi.mock("@/lib/notifications/email", () => ({ sendOrderNotification: vi.fn() }));
// Only this file's churches: the sweep also sees orders that other test files are using.
vi.mock("@/lib/stripe/client", () => ({
  getStripeForChurch: async (churchId: string) =>
    mocks.churches.has(churchId) ? { refunds: { create: mocks.refund } } : null,
}));
// What a canceled order sets off: the refund and the emails.
vi.mock("@/lib/orders/effect-queue", () => ({
  effectQueue: {
    enqueue: async (effect: { orderId: string; kind: string }) => {
      mocks.effects.push(effect);
    },
  },
  quietQueue: {
    enqueue: async (effect: { orderId: string; kind: string }) => {
      mocks.quiet.push(effect);
      await mocks.onQuiet?.(effect.orderId);
    },
  },
}));

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const TIMEOUT = 2 * HOUR; // the church setting's default

describe.skipIf(!process.env.DATABASE_URL)("no-show sweep", () => {
  let church: Church;
  let customerId: string;
  let number = 0;

  beforeAll(async () => {
    process.env.CRON_SECRET = "s3cret";
    church = await makeChurch();
    customerId = (await raw.customer.create({ data: { churchId: church.churchId, name: "Guest" } }))
      .id;
    mocks.churches.add(church.churchId);
  });
  afterAll(async () => {
    await raw.refund.deleteMany({ where: { order: { churchId: church.churchId } } });
    await cleanUp();
  });
  beforeEach(() => {
    mocks.refund.mockReset().mockResolvedValue({ id: "re_sweep", amount: 1000 });
  });

  /** A paid order that has been waiting for pickup for `waited` milliseconds. */
  async function waiting(waited: number, scheduled = false) {
    const since = new Date(Date.now() - waited);
    const order = await raw.order.create({
      data: {
        churchId: church.churchId,
        catalogId: church.catalogId,
        customerId,
        number: ++number,
        channel: "ONLINE",
        fulfillment: "PICKUP",
        status: "AWAITING_PICKUP",
        currency: "USD",
        subtotal: 1000,
        tax: 0,
        total: 1000,
        receiptLanguageVersion: 1,
        ...(scheduled ? { scheduledFor: since } : { updatedAt: since }),
        payments: {
          create: { method: "STRIPE_CARD", status: "CAPTURED", amount: 1000, currency: "USD" },
        },
      },
    });
    return order.id;
  }

  const run = () =>
    sweep(new Request("http://t/", { headers: { authorization: "Bearer s3cret" } }) as never);

  const statusOf = async (id: string) =>
    (await raw.order.findUniqueOrThrow({ where: { id } })).status;

  const effectsOf = (id: string) =>
    mocks.effects.filter((e) => e.orderId === id).map((e) => e.kind);

  it.each([false, true])(
    "cancels only orders between the two limits (scheduled: %s)",
    async (scheduled) => {
      const early = await waiting(TIMEOUT - MINUTE, scheduled);
      const due = await waiting(TIMEOUT + MINUTE, scheduled);
      const almostTooOld = await waiting(7 * DAY - MINUTE, scheduled);
      const tooOld = await waiting(7 * DAY + MINUTE, scheduled);
      const ancient = await waiting(90 * DAY, scheduled);
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});

      const res = await run();

      expect((await res.json()).skipped).toBeGreaterThanOrEqual(2);
      expect(warn).toHaveBeenCalled();
      warn.mockRestore();
      expect(await statusOf(early)).toBe("AWAITING_PICKUP");
      expect(await statusOf(due)).toBe("CANCELED");
      expect(await statusOf(almostTooOld)).toBe("CANCELED");
      expect(effectsOf(due)).toContain("stripe.refund");
      for (const id of [tooOld, ancient]) {
        expect(await statusOf(id)).toBe("AWAITING_PICKUP");
        expect(effectsOf(id)).toEqual([]);
      }
    },
  );

  /** A card order canceled `ago` milliseconds back and still not refunded. */
  async function unrefunded(
    ago: number,
    over: { status?: "REFUNDED" | "COMPLETED"; method?: "CASH" } = {},
  ) {
    const status = over.status ?? "CANCELED";
    const order = await raw.order.create({
      data: {
        churchId: church.churchId,
        catalogId: church.catalogId,
        customerId,
        number: ++number,
        channel: "ONLINE",
        fulfillment: "PICKUP",
        status,
        currency: "USD",
        subtotal: 1000,
        tax: 0,
        total: 1000,
        receiptLanguageVersion: 1,
        // Placed long before it was canceled: it is the cancel that counts.
        createdAt: new Date(Date.now() - 60 * DAY),
        events: {
          create: {
            fromStatus: "CONFIRMED",
            toStatus: status,
            createdAt: new Date(Date.now() - ago),
          },
        },
        payments: {
          create: {
            method: over.method ?? "STRIPE_CARD",
            status: "CAPTURED",
            amount: 1000,
            currency: "USD",
            externalId: `pi_sweep_${number}`,
          },
        },
      },
    });
    return order.id;
  }

  const paymentOf = async (orderId: string) =>
    (await raw.payment.findFirstOrThrow({ where: { orderId } })).status;

  it("tries again the refunds that did not go through, for a week", async () => {
    const canceled = await unrefunded(2 * DAY);
    const refunded = await unrefunded(7 * DAY - HOUR, { status: "REFUNDED" });
    const tooOld = await unrefunded(7 * DAY + HOUR);
    const cash = await unrefunded(HOUR, { method: "CASH" });
    const collected = await unrefunded(HOUR, { status: "COMPLETED" });
    const underWay = await unrefunded(MINUTE);

    expect((await (await run()).json()).refunded).toBeGreaterThanOrEqual(2);

    expect(await paymentOf(canceled)).toBe("REFUNDED");
    expect(await paymentOf(refunded)).toBe("REFUNDED");
    expect(await paymentOf(tooOld)).toBe("CAPTURED");
    expect(await paymentOf(cash)).toBe("CAPTURED");
    expect(await paymentOf(collected)).toBe("CAPTURED");
    // Its first refund may still be running, and would be reported as failed.
    expect(await paymentOf(underWay)).toBe("CAPTURED");
  });

  it("goes on after one refund fails, says so, and retries it next time", async () => {
    const first = await unrefunded(HOUR);
    const second = await unrefunded(HOUR);
    mocks.refund.mockRejectedValueOnce(new Error("Stripe is down"));
    const error = vi.spyOn(console, "error").mockImplementation(() => {});

    expect((await (await run()).json()).refundsFailed).toBeGreaterThanOrEqual(1);
    expect([await paymentOf(first), await paymentOf(second)].sort()).toEqual([
      "CAPTURED",
      "REFUNDED",
    ]);

    await run();
    error.mockRestore();
    expect([await paymentOf(first), await paymentOf(second)]).toEqual(["REFUNDED", "REFUNDED"]);
  });

  it("cancels an unpaid order left half-placed, after an hour, and no other draft", async () => {
    const draft = async (
      ago: number,
      method: "CASH" | "PAY_ON_PICKUP" | "STRIPE_CARD",
      status: "PENDING" | "CAPTURED" = "PENDING",
    ) => {
      const order = await raw.order.create({
        data: {
          churchId: church.churchId,
          catalogId: church.catalogId,
          customerId,
          number: ++number,
          channel: "ONLINE",
          fulfillment: "PICKUP",
          status: "DRAFT",
          currency: "USD",
          subtotal: 1000,
          tax: 0,
          total: 1000,
          receiptLanguageVersion: 1,
          createdAt: new Date(Date.now() - ago),
          payments: { create: { method, status, amount: 1000, currency: "USD" } },
        },
      });
      return order.id;
    };
    const left = await draft(HOUR + MINUTE, "PAY_ON_PICKUP");
    const cashDue = await draft(DAY, "CASH");
    const fresh = await draft(HOUR - MINUTE, "PAY_ON_PICKUP");
    const paid = await draft(DAY, "CASH", "CAPTURED");
    const card = await draft(DAY, "STRIPE_CARD");

    await run();

    expect(await statusOf(left)).toBe("CANCELED");
    expect(await statusOf(cashDue)).toBe("CANCELED");
    // Someone may still ask for it again, has taken money for it, or can still pay by card.
    for (const id of [fresh, paid, card]) expect(await statusOf(id)).toBe("DRAFT");
    // Nothing added to this step later can reach these guests.
    expect(mocks.effects.filter((e) => [left, cashDue].includes(e.orderId))).toEqual([]);
  });

  it("leaves a half-placed order alone once it is placed after the list was read", async () => {
    const make = async () => {
      const { id } = await raw.order.create({
        data: {
          churchId: church.churchId,
          catalogId: church.catalogId,
          customerId,
          number: ++number,
          channel: "ONLINE",
          fulfillment: "PICKUP",
          status: "DRAFT",
          currency: "USD",
          subtotal: 1000,
          tax: 0,
          total: 1000,
          receiptLanguageVersion: 1,
          createdAt: new Date(Date.now() - DAY),
        },
      });
      return id;
    };
    const ids = [await make(), await make()];
    // Canceling one is the moment the guest of the other asks for it again.
    let placed = "";
    mocks.onQuiet = async (orderId) => {
      if (placed || !ids.includes(orderId)) return;
      placed = ids.find((id) => id !== orderId) as string;
      await raw.order.update({ where: { id: placed }, data: { status: "SUBMITTED" } });
    };

    await run();

    mocks.onQuiet = undefined;
    expect(placed).not.toBe("");
    expect(await statusOf(placed)).toBe("SUBMITTED");
  });

  it("limits how many refunds one run makes", async () => {
    for (let i = 0; i < 30; i++) await unrefunded(HOUR);

    await run();
    expect(mocks.refund.mock.calls.length).toBeLessThanOrEqual(25);

    await run();
    expect(mocks.refund).toHaveBeenCalledTimes(30);
  });
});
