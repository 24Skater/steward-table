import { GET as sweep } from "@/app/api/cron/no-show-sweep/route";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { type Church, cleanUp, makeChurch, raw } from "./two-churches";

const mocks = vi.hoisted(() => ({ effects: [] as { orderId: string; kind: string }[] }));
// What a canceled order sets off: the refund and the emails.
vi.mock("@/lib/orders/effect-queue", () => ({
  effectQueue: {
    enqueue: async (effect: { orderId: string; kind: string }) => {
      mocks.effects.push(effect);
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
  });
  afterAll(cleanUp);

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
});
