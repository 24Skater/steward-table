import {
  POST as linkItem,
  GET as listCatalogItems,
} from "@/app/api/catalogs/[catalogId]/items/route";
import { POST as staffOrder } from "@/app/api/orders/route";
import { POST as guestOrder } from "@/app/api/storefront/orders/route";
import { POST as stripeCheckout } from "@/app/api/storefront/stripe/checkout/route";
import { POST as stripeWebhook } from "@/app/api/webhooks/stripe/route";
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

const mocks = vi.hoisted(() => ({ session: null as unknown, checkout: vi.fn(), event: vi.fn() }));
vi.mock("@/lib/auth", () => ({ auth: async () => mocks.session }));
// No test here reaches Stripe.
vi.mock("@/lib/stripe/client", () => ({
  getStripeForChurch: async () => ({
    checkout: { sessions: { create: mocks.checkout } },
    webhooks: { constructEvent: mocks.event },
  }),
  getStripeWebhookSecret: async () => "whsec_test",
}));

describe.skipIf(!process.env.DATABASE_URL)("orders and catalog items", () => {
  let mine: Church;
  let theirs: Church;
  let ownerId: string;

  beforeAll(async () => {
    process.env.NEXTAUTH_SECRET = "test-secret";
    mine = await makeChurch();
    theirs = await makeChurch();
    ownerId = (await makeUser("staff")).id;
    await raw.membership.create({
      data: { userId: ownerId, churchId: mine.churchId, roles: ["OWNER"] },
    });
    mocks.checkout.mockResolvedValue({ id: "cs_test", url: "https://pay.test/s" });
  });
  afterAll(cleanUp);

  /** A cart line that claims every price is one cent. */
  const line = (over: Record<string, unknown> = {}) => ({
    itemId: mine.itemId,
    catalogId: mine.catalogId,
    itemName: "Plate",
    quantity: 2,
    basePrice: 1,
    modifiers: [{ groupName: "Sides", optionName: "Extra", priceDelta: 0 }],
    totalPrice: 1,
    ...over,
  });

  const cart = (items: unknown[], over: Record<string, unknown> = {}) => ({
    churchSlug: mine.slug,
    customerName: "Guest",
    items,
    expectedTotal: 2400,
    ...over,
  });

  const orderRow = (id: string) =>
    raw.order.findUniqueOrThrow({
      where: { id },
      include: { items: true, payments: true, deliveryInfo: true },
    });

  const ordersHere = () => raw.order.count({ where: { churchId: mine.churchId } });

  it("cannot put another church's item in a catalog", async () => {
    mocks.session = await sessionFor(ownerId);
    const route = params({ catalogId: mine.catalogId });
    const url = `/api/catalogs/${mine.catalogId}/items`;

    const res = await linkItem(post(url, { itemId: theirs.itemId }), route);

    expect(res.status).toBe(404);
    const listed = await listCatalogItems(post(url), params({ catalogId: mine.catalogId }));
    expect((await listed.json()).map((row: { itemId: string }) => row.itemId)).toEqual([
      mine.itemId,
    ]);
  });

  it("prices a guest order from the database, with the delivery fee", async () => {
    const res = await guestOrder(
      post(
        "/api/storefront/orders",
        cart([line()], {
          fulfillment: "DELIVERY",
          zoneId: mine.zoneId,
          deliveryAddress: {
            line1: "1 St",
            city: "T",
            region: "R",
            postalCode: "00000",
            country: "US",
          },
          tip: 50,
          expectedTotal: 2750,
        }),
      ),
    );

    expect(res.status).toBe(201);
    const order = await orderRow((await res.json()).orderId);
    expect(order).toMatchObject({ subtotal: 2400, total: 2750 });
    expect(order.items[0]).toMatchObject({ unitPrice: 1200, total: 2400, itemName: "Plate" });
    expect(order.payments[0]).toMatchObject({ amount: 2750 });
  });

  it("keeps the translated name but not an invented one", async () => {
    const res = await guestOrder(
      post(
        "/api/storefront/orders",
        cart([line({ itemName: "Plato" }), line({ itemName: "Banquet", modifiers: [] })], {
          expectedTotal: 4400,
        }),
      ),
    );

    const order = await orderRow((await res.json()).orderId);
    expect(order.items.map((item) => item.itemName).sort()).toEqual(["Plate", "Plato"]);
  });

  it.each([
    ["another church's item", () => line({ itemId: theirs.itemId })],
    [
      "another church's catalog",
      () => line({ catalogId: theirs.catalogId, itemId: theirs.itemId }),
    ],
    ["an extra that is not on the item", () => line({ modifiers: [{ optionName: "Free" }] })],
    ["the same extra twice", () => line({ modifiers: [...line().modifiers, ...line().modifiers] })],
    ["a negative quantity", () => line({ quantity: -1 })],
  ])("refuses %s", async (_what, bad) => {
    const before = await ordersHere();

    const cash = await guestOrder(post("/api/storefront/orders", cart([line(), bad()])));
    const card = await stripeCheckout(
      post("/api/storefront/stripe/checkout", cart([line(), bad()])),
    );

    expect([cash.status, card.status]).toEqual([400, 400]);
    expect(await ordersHere()).toBe(before);
  });

  it("refuses guests, by cash or card, once a catalog is closed", async () => {
    const setStatus = (status: "OPEN" | "CLOSED") =>
      raw.catalog.update({ where: { id: mine.catalogId }, data: { status } });
    await setStatus("CLOSED");
    try {
      const cash = await guestOrder(post("/api/storefront/orders", cart([line()])));
      const card = await stripeCheckout(post("/api/storefront/stripe/checkout", cart([line()])));
      expect([cash.status, card.status]).toEqual([409, 400]);
    } finally {
      await setStatus("OPEN");
    }
  });

  it("does not record another church's delivery zone", async () => {
    const address = { line1: "1 St", city: "T", region: "R", postalCode: "00000", country: "US" };
    const res = await guestOrder(
      post(
        "/api/storefront/orders",
        cart([line()], {
          fulfillment: "DELIVERY",
          zoneId: theirs.zoneId,
          deliveryAddress: address,
          expectedTotal: 2700,
        }),
      ),
    );

    const order = await orderRow((await res.json()).orderId);
    expect(order.deliveryInfo?.zoneId).toBe(mine.zoneId);
    expect(order.total).toBe(2700);
  });

  it("charges the card what the database says", async () => {
    mocks.checkout.mockClear();

    const res = await stripeCheckout(post("/api/storefront/stripe/checkout", cart([line()])));

    expect(res.status).toBe(200);
    const [{ line_items, metadata }] = mocks.checkout.mock.calls[0] ?? [];
    expect(line_items[0]).toMatchObject({ quantity: 2, price_data: { unit_amount: 1200 } });
    expect(await orderRow(metadata.orderId)).toMatchObject({ total: 2400 });
  });

  it("prices a staff order from the database and refuses another church's item", async () => {
    mocks.session = await sessionFor(ownerId);
    const body = (itemId: string) => ({
      catalogId: mine.catalogId,
      channel: "PHONE",
      fulfillment: "PICKUP",
      customerName: "Caller",
      paymentMethod: "CASH",
      items: [{ itemId, itemName: "Plate", quantity: 1, unitPrice: 1 }],
    });

    expect((await staffOrder(post("/api/orders", body(theirs.itemId)))).status).toBe(400);
    const res = await staffOrder(post("/api/orders", body(mine.itemId)));

    expect(await orderRow((await res.json()).orderId)).toMatchObject({ total: 1000 });
  });

  it("confirms an order when its own church reports the payment", async () => {
    const created = await guestOrder(post("/api/storefront/orders", cart([line()])));
    const { orderId } = await created.json();
    const metadata = { orderId, churchId: mine.churchId };
    mocks.event.mockReturnValue({
      id: "evt_2",
      type: "checkout.session.completed",
      data: { object: { metadata, amount_total: 2400, currency: "usd", payment_intent: "pi_2" } },
    });

    const res = await stripeWebhook(
      post(
        "/api/webhooks/stripe",
        { type: "checkout.session.completed", data: { object: { metadata } } },
        { "stripe-signature": "sig" },
      ),
    );

    expect(res.status).toBe(200);
    expect((await orderRow(orderId)).status).toBe("CONFIRMED");
  });

  it("charges the catalog's own price when it has one", async () => {
    const church = await makeChurch();
    await raw.catalogItem.updateMany({
      where: { catalogId: church.catalogId },
      data: { priceOverride: 700 },
    });

    const res = await guestOrder(
      post("/api/storefront/orders", {
        churchSlug: church.slug,
        customerName: "Guest",
        items: [line({ itemId: church.itemId, catalogId: church.catalogId })],
        expectedTotal: 1800,
      }),
    );

    expect(await orderRow((await res.json()).orderId)).toMatchObject({ total: 1800 });
  });

  it.each(["item", "catalog entry", "extra", "extra's link", "group"] as const)(
    "refuses a deleted %s and says to remove it",
    async (what) => {
      const church = await makeChurch();
      const inChurch = { churchId: church.churchId };
      const data = { deletedAt: new Date() };
      await {
        item: () => raw.item.updateMany({ where: inChurch, data }),
        "catalog entry": () => raw.catalogItem.updateMany({ where: { item: inChurch }, data }),
        extra: () => raw.modifierOption.updateMany({ where: { group: inChurch }, data }),
        "extra's link": () => raw.itemModifierGroup.updateMany({ where: { item: inChurch }, data }),
        group: () => raw.modifierGroup.updateMany({ where: inChurch, data }),
      }[what]();

      const res = await guestOrder(
        post("/api/storefront/orders", {
          churchSlug: church.slug,
          customerName: "Guest",
          items: [line({ itemId: church.itemId, catalogId: church.catalogId })],
        }),
      );

      expect(res.status).toBe(400);
      const { error } = await res.json();
      expect(error).toContain('"Plate"');
      expect(error).toContain("no longer available");
      expect(error).toContain("Remove it");
      expect(error).not.toContain("again and");
    },
  );

  it("ignores a payment notice that names another church's order", async () => {
    const created = await guestOrder(post("/api/storefront/orders", cart([line()])));
    const { orderId } = await created.json();
    const metadata = { orderId, churchId: theirs.churchId };
    mocks.event.mockReturnValue({
      id: "evt_1",
      type: "checkout.session.completed",
      data: { object: { metadata, amount_total: 1, currency: "usd", payment_intent: "pi_1" } },
    });

    await stripeWebhook(
      post(
        "/api/webhooks/stripe",
        { type: "checkout.session.completed", data: { object: { metadata } } },
        { "stripe-signature": "sig" },
      ),
    );

    expect((await orderRow(orderId)).payments[0]).toMatchObject({ status: "PENDING" });
  });
});
