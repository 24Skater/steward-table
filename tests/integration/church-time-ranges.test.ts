import OrdersPageRoute from "@/app/(dashboard)/orders/page";
import ReportsPageRoute from "@/app/(dashboard)/reports/page";
import { POST as quickEntry } from "@/app/api/fundraisers/[catalogId]/orders/route";
import { GET as exportOrders } from "@/app/api/orders/export/route";
import { GET as reports } from "@/app/api/reports/route";
import { GET as timeSlots } from "@/app/api/storefront/[churchSlug]/time-slots/route";
import { POST as guestOrder } from "@/app/api/storefront/orders/route";
import { POST as stripeCheckout } from "@/app/api/storefront/stripe/checkout/route";
import { POST as volunteerOrder } from "@/app/api/v/[token]/orders/route";
import { createVolunteerLink } from "@/lib/fundraisers/volunteer-links";
import { NextRequest } from "next/server";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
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

const LA = "America/Los_Angeles";
// Wednesday noon in Los Angeles.
const NOW = "2026-07-15T19:00:00Z";

/** The props of the first element in a rendered page that has `key`. */
function propsWith(node: unknown, key: string): Record<string, unknown> | undefined {
  if (Array.isArray(node)) {
    return node.map((child) => propsWith(child, key)).find(Boolean);
  }
  const props = (node as { props?: Record<string, unknown> } | null)?.props;
  if (!props) return undefined;
  return key in props ? props : propsWith(props.children, key);
}

describe.skipIf(!process.env.DATABASE_URL)("days and times at the edges", () => {
  let ownerId: string;

  beforeAll(async () => {
    process.env.NEXTAUTH_SECRET = "test-secret";
    mocks.checkout.mockResolvedValue({ id: "cs_test", url: "https://pay.test/s" });
    ownerId = (await makeUser("staff")).id;
  });
  afterEach(() => {
    vi.useRealTimers();
  });
  afterAll(cleanUp);

  async function ownedChurch() {
    const church = await makeChurch();
    await raw.church.update({ where: { id: church.churchId }, data: { timezone: LA } });
    await raw.membership.create({
      data: { userId: ownerId, churchId: church.churchId, roles: ["OWNER"] },
    });
    mocks.session = await sessionFor(ownerId);
    const mine = (mocks.session as { user: { memberships: { churchId: string }[] } }).user;
    mine.memberships = mine.memberships.filter((m) => m.churchId === church.churchId);
    vi.useFakeTimers({ toFake: ["Date"], now: new Date(NOW) });
    return church;
  }

  const body = (church: Church, over: Record<string, unknown> = {}) => ({
    churchSlug: church.slug,
    customerName: "Guest",
    volunteerName: "Vee",
    phone: "555-0100",
    fulfillment: "PICKUP",
    clientRequestId: crypto.randomUUID(),
    expectedTotal: 1000,
    items: [{ itemId: church.itemId, catalogId: church.catalogId, quantity: 1, modifiers: [] }],
    ...over,
  });

  /** One order per time, created then; item names say which is which. */
  async function ordersAt(church: Church, ...times: string[]) {
    for (const at of times) {
      const res = await guestOrder(post("/api/storefront/orders", body(church)));
      const { orderId } = (await res.json()) as { orderId: string };
      await raw.order.update({ where: { id: orderId }, data: { createdAt: new Date(at) } });
      await raw.orderItem.updateMany({ where: { orderId }, data: { itemName: at } });
    }
  }

  const senders = async (church: Church) => {
    const { token } = await createVolunteerLink({ ...church, createdById: ownerId });
    return {
      cash: (b: unknown) => guestOrder(post("/api/storefront/orders", b)),
      card: (b: unknown) => stripeCheckout(post("/api/storefront/stripe/checkout", b)),
      staff: (b: unknown) =>
        quickEntry(
          post(`/api/fundraisers/${church.catalogId}/orders`, b),
          params({ catalogId: church.catalogId }),
        ),
      volunteer: (b: unknown) =>
        volunteerOrder(post(`/api/v/${token}/orders`, b), params({ token })),
    };
  };

  it("takes a wall time or one with its offset, and refuses any other date", async () => {
    const church = await ownedChurch();
    for (const [way, send] of Object.entries(await senders(church))) {
      for (const scheduledFor of ["2026-07-16 18:00", "July 16, 2026 18:00", "2026-07-16"]) {
        const res = await send(body(church, { scheduledFor }));
        expect([way, scheduledFor, res.status]).toEqual([way, scheduledFor, 422]);
      }
      for (const scheduledFor of [
        "2026-07-16T18:00",
        "2026-07-16T18:00:00",
        "2026-07-17T01:00:00.000Z",
        "2026-07-16T18:00:00-07:00",
        "2026-07-16T18:00:00-0700",
        "",
        null,
      ]) {
        const res = await send(body(church, { scheduledFor }));
        expect([way, scheduledFor, res.ok]).toEqual([way, scheduledFor, true]);
      }
    }
  });

  it.each(["9999-99-99", "2026-02-30", "0000-01-01", "9999-12-31", "tomorrow"])(
    "answers 400 for the slots of %s",
    async (date) => {
      const church = await ownedChurch();
      const url = `http://localhost:3000/api/storefront/${church.slug}/time-slots?date=${date}`;
      const res = await timeSlots(new NextRequest(url), params({ churchSlug: church.slug }));
      expect(res.status).toBe(400);
    },
  );

  const csv = async (range: string) => {
    const url = `http://localhost:3000/api/orders/export?range=${range}`;
    const res = await exportOrders(new NextRequest(url));
    expect(res.status).toBe(200);
    return (await res.text()).split("\r\n").slice(1);
  };

  it("exports the last seven days from the church's midnight, and all for an unknown range", async () => {
    const church = await ownedChurch();
    await ordersAt(church, "2026-07-08T06:59:00Z", "2026-07-08T07:01:00Z");
    expect(await csv("week")).toEqual([expect.stringContaining("2026-07-08 00:01:00")]);
    for (const range of ["constructor", "__proto__", "toString", "all"]) {
      expect(await csv(range)).toHaveLength(2);
    }
  });

  it("counts this week's top items from the church's midnight on Sunday", async () => {
    const church = await ownedChurch();
    await ordersAt(church, "2026-07-12T06:59:00Z", "2026-07-12T07:01:00Z");
    const url = `http://localhost:3000/api/reports?range=today&churchId=${church.churchId}`;
    const fromApi = await (await reports(new NextRequest(url))).json();
    const page = propsWith(await ReportsPageRoute(), "initialData");
    const fromPage = page?.initialData as typeof fromApi;
    for (const { topItems } of [fromApi, fromPage]) {
      expect(topItems).toEqual([{ itemName: "2026-07-12T07:01:00Z", count: 1 }]);
    }
  });

  it("starts the orders list's today at the church's midnight", async () => {
    const church = await ownedChurch();
    await ordersAt(church, "2026-07-15T06:59:00Z", "2026-07-15T07:01:00Z");
    const page = propsWith(await OrdersPageRoute({ searchParams: Promise.resolve({}) }), "orders");
    const listed = page?.orders as { createdAt: Date }[];
    expect(listed.map((o) => o.createdAt.toISOString())).toEqual(["2026-07-15T07:01:00.000Z"]);
  });
});
