import { POST as quickEntry } from "@/app/api/fundraisers/[catalogId]/orders/route";
import { POST as staffOrder } from "@/app/api/orders/route";
import { POST as guestOrder } from "@/app/api/storefront/orders/route";
import { POST as stripeCheckout } from "@/app/api/storefront/stripe/checkout/route";
import { POST as volunteerOrder } from "@/app/api/v/[token]/orders/route";
import { createVolunteerLink } from "@/lib/fundraisers/volunteer-links";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  type Church,
  cleanUp,
  makeChurch,
  makeUser,
  params,
  post,
  raw,
  sessionFor,
} from "./two-churches";

const mocks = vi.hoisted(() => ({ session: null as unknown, checkout: vi.fn() }));
vi.mock("@/lib/auth", () => ({ auth: async () => mocks.session }));
// No test here reaches Stripe.
vi.mock("@/lib/stripe/client", () => ({
  getStripeForChurch: async () => ({ checkout: { sessions: { create: mocks.checkout } } }),
  getStripeWebhookSecret: async () => "whsec_test",
}));

type Body = Record<string, unknown>;

const line = (church: Church, over: Body = {}) => ({
  itemId: church.itemId,
  catalogId: church.catalogId,
  itemName: "Plate",
  quantity: 1,
  basePrice: 1000,
  modifiers: [] as Array<{ groupName?: string; optionName: string; priceDelta: number }>,
  totalPrice: 1000,
  ...over,
});

const cart = (church: Church, over: Body = {}) => ({
  churchSlug: church.slug,
  customerName: "Guest",
  items: [line(church)],
  expectedTotal: 1000,
  ...over,
});

const address = (postalCode = "00000") => ({
  line1: "1 St",
  city: "T",
  region: "R",
  postalCode,
  country: "US",
});

const delivery = (over: Body = {}) => ({
  fulfillment: "DELIVERY",
  deliveryAddress: address(),
  expectedTotal: 1300,
  ...over,
});

const count = (church: Church) => raw.order.count({ where: { churchId: church.churchId } });

const settings = (church: Church, brandTokens: Body) =>
  raw.churchSettings.update({
    where: { churchId: church.churchId },
    data: { brandTokens: brandTokens as never },
  });

const ways = [
  ["cash", "/api/storefront/orders", guestOrder],
  ["card", "/api/storefront/stripe/checkout", stripeCheckout],
] as const;

describe.skipIf(!process.env.DATABASE_URL).each(ways)(
  "order rules, guest %s",
  (_way, url, send) => {
    beforeAll(() => {
      process.env.NEXTAUTH_SECRET = "test-secret";
      mocks.checkout.mockResolvedValue({ id: "cs_test", url: "https://pay.test/s" });
    });

    const order = async (body: Body) => {
      const res = await send(post(url, body));
      return {
        status: res.status,
        ...((await res.json()) as Body & {
          error?: string;
          priceChange?: unknown;
          reloadTimes?: boolean;
        }),
      };
    };

    /** Refused with these words, and nothing created or sent to Stripe. */
    const refused = async (church: Church, body: Body, ...words: string[]) => {
      mocks.checkout.mockClear();
      const before = await count(church);
      const res = await order(body);
      expect(res.status).toBeGreaterThanOrEqual(400);
      for (const word of words) expect(res.error).toContain(word);
      expect(await count(church)).toBe(before);
      expect(mocks.checkout).not.toHaveBeenCalled();
      return res;
    };

    const accepted = async (church: Church, body: Body) => {
      const res = await order(body);
      expect(res.error).toBeUndefined();
      return raw.order.findFirstOrThrow({
        where: { churchId: church.churchId },
        orderBy: { createdAt: "desc" },
        include: { deliveryInfo: true },
      });
    };

    it("refuses a sold out item", async () => {
      const church = await makeChurch();
      await raw.catalogItem.updateMany({
        where: { catalogId: church.catalogId },
        data: { isAvailable: false },
      });
      await refused(church, cart(church), '"Plate"', "sold out", "Remove it");
    });

    it("refuses an item the church switched off", async () => {
      const church = await makeChurch();
      await raw.item.update({ where: { id: church.itemId }, data: { status: "INACTIVE" } });
      await refused(church, cart(church), '"Plate"', "sold out");
    });

    it("refuses more than the per-order maximum, split over lines too", async () => {
      const church = await makeChurch();
      await raw.catalogItem.updateMany({
        where: { catalogId: church.catalogId },
        data: { maxQuantityPerOrder: 2 },
      });
      const words = ['"Plate"', "limited to 2"];
      await refused(church, cart(church, { items: [line(church, { quantity: 3 })] }), ...words);
      const split = [line(church, { quantity: 2 }), line(church)];
      await refused(church, cart(church, { items: split }), ...words);
      await accepted(
        church,
        cart(church, { items: [line(church), line(church)], expectedTotal: 2000 }),
      );
    });

    it("refuses a missing required choice, too few and too many", async () => {
      const church = await makeChurch();
      const group = await raw.modifierGroup.findFirstOrThrow({
        where: { churchId: church.churchId },
      });
      await raw.modifierOption.create({ data: { groupId: group.id, name: "Rice", priceDelta: 0 } });
      const extra = { optionName: "Extra", priceDelta: 200 };
      const rice = { optionName: "Rice", priceDelta: 0 };
      const withChoices = (modifiers: unknown[], expectedTotal: number) =>
        cart(church, { items: [line(church, { modifiers })], expectedTotal });

      await refused(church, withChoices([extra, rice], 1200), '"Plate"', "at most 1", '"Sides"');

      await raw.itemModifierGroup.updateMany({
        where: { itemId: church.itemId },
        data: { overrideIsRequired: true },
      });
      await refused(church, withChoices([], 1000), '"Plate"', "at least 1", '"Sides"');

      await raw.itemModifierGroup.updateMany({
        where: { itemId: church.itemId },
        data: { overrideMin: 2, overrideMax: 2 },
      });
      await refused(church, withChoices([extra], 1200), "at least 2");
      await accepted(church, withChoices([extra, rice], 1200));
    });

    it("refuses zero, negative, fractional and huge quantities", async () => {
      const church = await makeChurch();
      for (const quantity of [0, -1, 1.5, 1_000_000]) {
        await refused(church, cart(church, { items: [line(church, { quantity })] }), "items");
      }
    });

    it("refuses two sales in one order", async () => {
      const church = await makeChurch();
      const other = await raw.catalog.create({
        data: { churchId: church.churchId, name: "Bake", slug: "bake", status: "OPEN" },
      });
      await raw.catalogItem.create({ data: { catalogId: other.id, itemId: church.itemId } });
      const items = [line(church), line(church, { catalogId: other.id })];
      await refused(church, cart(church, { items, expectedTotal: 2000 }), '"Plate"', "separate");
    });

    it("refuses a sale that has closed or not opened", async () => {
      const church = await makeChurch();
      const dates = (data: { opensAt?: Date | null; closesAt?: Date | null }) =>
        raw.catalog.update({ where: { id: church.catalogId }, data });
      await dates({ closesAt: new Date(Date.now() - 60_000) });
      await refused(church, cart(church), "closed");
      await dates({ closesAt: null, opensAt: new Date(Date.now() + 3_600_000) });
      await refused(church, cart(church), "not open yet");
    });

    it("takes the delivery fee from the zone that has the postcode", async () => {
      const church = await makeChurch();
      for (const zoneId of [undefined, "made-up"]) {
        const made = await accepted(church, cart(church, delivery({ zoneId })));
        expect(made.total).toBe(1300);
        expect(made.deliveryInfo?.zoneId).toBe(church.zoneId);
      }
    });

    it("refuses delivery outside the zones, or with no address", async () => {
      const church = await makeChurch();
      const outside = delivery({ deliveryAddress: address("99999"), expectedTotal: 1000 });
      await refused(church, cart(church, outside), "99999", "pickup");
      await refused(church, cart(church, delivery({ deliveryAddress: null })), "address");
    });

    it("refuses delivery under the zone's minimum", async () => {
      const church = await makeChurch();
      await raw.deliveryZone.update({
        where: { id: church.zoneId },
        data: { minOrderCents: 2500 },
      });
      await refused(church, cart(church, delivery()), "$25.00", "$15.00");
    });

    it("delivers for no fee when the church has no zones", async () => {
      const church = await makeChurch();
      await raw.deliveryZone.delete({ where: { id: church.zoneId } });
      const made = await accepted(church, cart(church, delivery({ expectedTotal: 1000 })));
      expect(made.total).toBe(1000);
    });

    it("refuses delivery of fewer items than the sale asks for", async () => {
      const church = await makeChurch();
      await raw.catalog.update({
        where: { id: church.catalogId },
        data: { minItemsForDelivery: 3 },
      });
      await refused(church, cart(church, delivery()), "3 items");
    });

    it("refuses a pickup time that has passed, is outside pickup hours or is full", async () => {
      const church = await makeChurch();
      await settings(church, {
        pickupWindowStartHour: 10,
        pickupWindowEndHour: 12,
        maxOrdersPerSlot: 1,
      });
      const at = (days: number, time: string) => {
        const d = new Date(Date.now() + days * 86_400_000);
        const two = (n: number) => String(n).padStart(2, "0");
        return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}T${time}:00`;
      };
      const passed = await refused(
        church,
        cart(church, { scheduledFor: at(-1, "11:00") }),
        "passed",
      );
      expect(passed.reloadTimes).toBe(true);
      await refused(church, cart(church, { scheduledFor: at(1, "09:30") }), "pickup hours");
      await refused(church, cart(church, { scheduledFor: at(1, "12:00") }), "pickup hours");
      await accepted(church, cart(church, { scheduledFor: at(1, "11:00") }));
      const full = await refused(church, cart(church, { scheduledFor: at(1, "11:00") }), "full");
      expect(full.reloadTimes).toBe(true);
    });

    it("refuses a way of getting the order that the church has switched off", async () => {
      const church = await makeChurch();
      await settings(church, {});
      await refused(church, cart(church, delivery()), "Delivery is not offered");
      await refused(church, cart(church, { fulfillment: "DINE_IN" }), "Dine-in is not offered");
      await settings(church, { pickupEnabled: false, deliveryEnabled: true });
      await refused(church, cart(church), "Pickup is not offered");
      await refused(church, cart(church, { fulfillment: undefined }), "Pickup is not offered");
      await accepted(church, cart(church, delivery()));
    });

    it("refuses a way of getting the order it does not know", async () => {
      const church = await makeChurch();
      await refused(church, cart(church, { fulfillment: "DRONE" }), "pickup or delivery");
    });

    it("refuses a total the guest was not shown, with the new prices", async () => {
      const church = await makeChurch();
      await raw.item.update({ where: { id: church.itemId }, data: { defaultPrice: 1100 } });
      const res = await refused(church, cart(church), "Prices have changed", "Plate", "$11.00");
      expect(res.status).toBe(409);
      expect(res.priceChange).toEqual({
        total: 1100,
        lines: [{ basePrice: 1100, modifiers: [] }],
      });
      await accepted(church, cart(church, { expectedTotal: 1100 }));
    });

    it("says what to do to a page that does not send its total", async () => {
      const church = await makeChurch();
      await refused(church, cart(church, { expectedTotal: undefined }), "Reload", "cart is saved");
    });
  },
);

describe.skipIf(!process.env.DATABASE_URL)("order rules, staff and volunteers", () => {
  let church: Church;
  let ownerId: string;

  beforeAll(async () => {
    church = await makeChurch();
    ownerId = (await makeUser("staff")).id;
    await raw.membership.create({
      data: { userId: ownerId, churchId: church.churchId, roles: ["OWNER"] },
    });
    // Everything a guest is refused for: sold out, over the maximum, a required choice left out.
    await raw.catalogItem.updateMany({
      where: { catalogId: church.catalogId },
      data: { isAvailable: false, maxQuantityPerOrder: 1 },
    });
    await raw.itemModifierGroup.updateMany({
      where: { itemId: church.itemId },
      data: { overrideIsRequired: true },
    });
  });
  afterAll(cleanUp);

  const body = (over: Body = {}) => ({
    volunteerName: "Vee",
    customerName: "Walk up",
    phone: "5550100",
    clientRequestId: crypto.randomUUID(),
    items: [line(church, { quantity: 2 })],
    ...over,
  });

  it("lets the staff dialog sell what guests cannot", async () => {
    mocks.session = await sessionFor(ownerId);
    const res = await staffOrder(
      post("/api/orders", {
        catalogId: church.catalogId,
        channel: "IN_PERSON",
        fulfillment: "PICKUP",
        customerName: "Caller",
        paymentMethod: "CASH",
        items: [{ itemId: church.itemId, itemName: "Plate", quantity: 2, unitPrice: 1000 }],
      }),
    );
    expect(res.status).toBe(201);
  });

  it.each(["quick entry", "volunteer link"])("keeps %s as it was", async (way) => {
    mocks.session = await sessionFor(ownerId);
    const { token } = await createVolunteerLink({ ...church, createdById: ownerId });
    const send = (b: Body) =>
      way === "quick entry"
        ? quickEntry(
            post(`/api/fundraisers/${church.catalogId}/orders`, b),
            params({ catalogId: church.catalogId }),
          )
        : volunteerOrder(post(`/api/v/${token}/orders`, b), params({ token }));

    expect((await send(body())).status).toBe(201);
    const free = await send(body({ fulfillment: "DELIVERY", deliveryAddress: address("99999") }));
    expect(free.status).toBe(201);
  });
});
