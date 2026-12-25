import AuditLogPage from "@/app/(dashboard)/settings/audit/page";
import WebhooksPage from "@/app/(dashboard)/settings/webhooks/page";
import KitchenPrintPage from "@/app/(kitchen)/kitchen/print/page";
import { PATCH as editCatalog } from "@/app/api/catalogs/[catalogId]/route";
import { POST as newFundraiser } from "@/app/api/fundraisers/route";
import { GET as exportOrders } from "@/app/api/orders/export/route";
import { GET as reports } from "@/app/api/reports/route";
import { PATCH as settings } from "@/app/api/settings/church/route";
import { GET as timeSlots } from "@/app/api/storefront/[churchSlug]/time-slots/route";
import { POST as guestOrder } from "@/app/api/storefront/orders/route";
import { POST as stripeCheckout } from "@/app/api/storefront/stripe/checkout/route";
import { sendOrderNotification } from "@/lib/notifications/email";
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

const mocks = vi.hoisted(() => {
  process.env.RESEND_API_KEY = "re_test";
  return { session: null as unknown, checkout: vi.fn(), send: vi.fn() };
});
vi.mock("@/lib/auth", () => ({ auth: async () => mocks.session }));
// No test here reaches Stripe or Resend.
vi.mock("@/lib/stripe/client", () => ({
  getStripeForChurch: async () => ({ checkout: { sessions: { create: mocks.checkout } } }),
  getStripeWebhookSecret: async () => "whsec_test",
}));
vi.mock("resend", () => ({
  Resend: function Resend() {
    return { emails: { send: mocks.send } };
  },
}));

const NY = "America/New_York";
const LA = "America/Los_Angeles";
const TOKYO = "Asia/Tokyo";

/** Only the clock is faked: the database still needs real timers. */
const clock = (iso: string) => vi.useFakeTimers({ toFake: ["Date"], now: new Date(iso) });

async function churchIn(timezone: string, brandTokens: Record<string, unknown> = {}) {
  const church = await makeChurch();
  await raw.church.update({ where: { id: church.churchId }, data: { timezone } });
  await raw.churchSettings.update({
    where: { churchId: church.churchId },
    data: { brandTokens: brandTokens as never },
  });
  return church;
}

async function slots(church: Church, date?: string) {
  const query = date ? `?date=${date}` : "";
  const res = await timeSlots(
    new NextRequest(`http://localhost:3000/api/storefront/${church.slug}/time-slots${query}`),
    params({ churchSlug: church.slug }),
  );
  return (await res.json()) as {
    date: string;
    slots: { value: string; label: string; available: boolean }[];
  };
}

const body = (church: Church, scheduledFor: string | null, over: Record<string, unknown> = {}) => ({
  churchSlug: church.slug,
  customerName: "Guest",
  scheduledFor,
  expectedTotal: 1000,
  items: [{ itemId: church.itemId, catalogId: church.catalogId, quantity: 1, modifiers: [] }],
  ...over,
});
const cash = (church: Church, at: string | null, over?: Record<string, unknown>) =>
  guestOrder(post("/api/storefront/orders", body(church, at, over)));
const card = (church: Church, at: string | null) =>
  stripeCheckout(post("/api/storefront/stripe/checkout", body(church, at)));

const stored = async (church: Church) =>
  (
    await raw.order.findMany({ where: { churchId: church.churchId }, orderBy: { number: "asc" } })
  ).map((o) => o.scheduledFor?.toISOString() ?? null);

describe.skipIf(!process.env.DATABASE_URL)("pickup times on the church's clock", () => {
  let ownerId: string;

  beforeAll(async () => {
    process.env.NEXTAUTH_SECRET = "test-secret";
    mocks.checkout.mockResolvedValue({ id: "cs_test", url: "https://pay.test/s" });
    mocks.send.mockResolvedValue({ data: { id: "em" }, error: null });
    ownerId = (await makeUser("staff")).id;
  });
  afterEach(() => {
    vi.useRealTimers();
  });
  afterAll(cleanUp);

  const ownerOf = async (church: Church) => {
    await raw.membership.create({
      data: { userId: ownerId, churchId: church.churchId, roles: ["OWNER"] },
    });
    mocks.session = await sessionFor(ownerId);
    const mine = (mocks.session as { user: { memberships: { churchId: string }[] } }).user;
    mine.memberships = mine.memberships.filter((m) => m.churchId === church.churchId);
  };

  it.each([
    [NY, "2026-07-15T19:00:00Z", "2026-07-15", "15:30", "3:30 PM"],
    [LA, "2026-07-15T19:00:00Z", "2026-07-15", "12:30", "12:30 PM"],
    [TOKYO, "2026-07-15T19:00:00Z", "2026-07-16", "10:00", "10:00 AM"],
    // Ten at night in New York: still the 15th, with nothing left to offer.
    [NY, "2026-07-16T02:00:00Z", "2026-07-15", null, null],
  ])("lists today's times in %s at %s", async (zone, now, day, first, label) => {
    const church = await churchIn(zone);
    clock(now);
    const listed = await slots(church);
    expect(listed.date).toBe(day);
    expect(listed.slots[0]?.value ?? null).toBe(first ? `${day}T${first}:00` : null);
    expect(listed.slots[0]?.label ?? null).toBe(label);
  });

  it.each([
    [NY, "2026-07-15T22:00:00.000Z"],
    [LA, "2026-07-16T01:00:00.000Z"],
    [TOKYO, "2026-07-15T09:00:00.000Z"],
  ])("stores 6pm in %s as that instant, cash and card", async (zone, instant) => {
    const church = await churchIn(zone);
    clock("2026-07-15T08:00:00Z");
    expect((await cash(church, "2026-07-15T18:00:00")).status).toBe(201);
    expect((await card(church, "2026-07-15T18:00:00")).status).toBe(200);
    expect(await stored(church)).toEqual([instant, instant]);
  });

  it("takes only the offered times, and ASAP", async () => {
    const church = await churchIn(NY);
    clock("2026-07-15T15:00:00Z");
    for (const time of ["18:00:01", "18:10:00", "09:30:00", "20:00:00"]) {
      expect((await cash(church, `2026-07-15T${time}`)).status).toBe(422);
      expect((await card(church, `2026-07-15T${time}`)).status).toBe(422);
    }
    expect((await cash(church, "2026-07-15T10:30:00")).status).toBe(422); // passed: it is 11am
    expect((await cash(church, null)).status).toBe(201);
    expect(await stored(church)).toEqual([null]);
  });

  it("counts each slot on the church's clock", async () => {
    const church = await churchIn(TOKYO, { maxOrdersPerSlot: 1 });
    clock("2026-07-14T00:00:00Z");
    await cash(church, "2026-07-15T18:00:00");
    const listed = await slots(church, "2026-07-15");
    expect(listed.slots.filter((s) => !s.available).map((s) => s.value)).toEqual([
      "2026-07-15T18:00:00",
    ]);
  });

  it.each([
    [NY, "2026-03-08", ["01:00", "01:30", "03:00", "03:30"]],
    [NY, "2026-11-01", ["01:00", "01:30", "02:00", "02:30", "03:00", "03:30"]],
    [LA, "2026-03-08", ["01:00", "01:30", "03:00", "03:30"]],
    ["Australia/Sydney", "2026-10-04", ["01:00", "01:30", "03:00", "03:30"]],
  ])("offers each real time once in %s on %s", async (zone, day, times) => {
    const church = await churchIn(zone, { pickupWindowStartHour: 1, pickupWindowEndHour: 4 });
    clock("2026-03-01T00:00:00Z");
    const listed = await slots(church, day);
    expect(listed.slots.map((s) => s.value.slice(11, 16))).toEqual(times);
  });

  it.each([
    ["cash", cash, 201],
    ["card", card, 200],
  ] as const)("gives the last place to one of many %s orders at once", async (_way, send, ok) => {
    const church = await churchIn(NY, { maxOrdersPerSlot: 1 });
    clock("2026-07-15T15:00:00Z");
    for (let round = 0; round < 3; round++) {
      const at = `2026-07-${16 + round}T18:00:00`;
      const sent = await Promise.all(Array.from({ length: 5 }, () => send(church, at)));
      expect(sent.map((res) => res.status).sort()).toEqual([ok, 422, 422, 422, 422]);
    }
  });

  it("does not fail on a zone it does not know", async () => {
    const church = await churchIn("Nowhere/Nothing");
    clock("2026-07-15T12:00:00Z");
    expect((await slots(church, "2026-07-16")).slots).not.toHaveLength(0);
    expect((await cash(church, "2026-07-16T12:00:00")).status).toBe(201);
  });

  it("refuses to save a zone it does not know", async () => {
    const church = await churchIn(NY);
    await ownerOf(church);
    const save = (timezone: string) =>
      settings(
        new NextRequest("http://localhost:3000/api/settings/church", {
          method: "PATCH",
          body: JSON.stringify({ timezone }),
        }),
      );
    expect((await save("Nowhere/Nothing")).status).toBe(400);
    expect((await save("Europe/London")).status).toBe(200);
    const row = await raw.church.findUniqueOrThrow({ where: { id: church.churchId } });
    expect(row.timezone).toBe("Europe/London");
  });

  it("writes the church's time in the email, on the ticket and in the export", async () => {
    const church = await churchIn(NY);
    clock("2026-07-15T15:00:00Z");
    const res = await cash(church, "2026-07-15T18:00:00", { email: "guest@example.org" });
    const { orderId } = (await res.json()) as { orderId: string };
    mocks.send.mockClear();
    await sendOrderNotification(orderId, "SUBMITTED");
    expect(mocks.send.mock.calls.at(-1)?.[0].html).toContain("Jul 15, 2026, 6:00 PM");

    await ownerOf(church);
    // The database stamps createdAt itself, on the real clock.
    const data = { status: "IN_KITCHEN" as const, createdAt: new Date("2026-07-15T15:00:00Z") };
    await raw.order.update({ where: { id: orderId }, data });
    expect(JSON.stringify(await KitchenPrintPage())).toContain("06:00 PM");

    const csv = await (
      await exportOrders(new NextRequest("http://localhost:3000/api/orders/export?range=today"))
    ).text();
    expect(csv).toContain("2026-07-15 18:00:00");
    expect(csv).toContain("2026-07-15 11:00:00");
  });

  it("starts today at the church's midnight in reports and exports", async () => {
    const church = await churchIn(LA);
    await ownerOf(church);
    clock("2026-07-15T19:00:00Z");
    await cash(church, null);
    await cash(church, null);
    const [first, second] = await raw.order.findMany({
      where: { churchId: church.churchId },
      orderBy: { number: "asc" },
    });
    // 11:59pm on the 14th and one minute past midnight on the 15th, in Los Angeles.
    await raw.order.update({
      where: { id: first?.id },
      data: { createdAt: new Date("2026-07-15T06:59:00Z") },
    });
    await raw.order.update({
      where: { id: second?.id },
      data: { createdAt: new Date("2026-07-15T07:01:00Z") },
    });

    const url = `http://localhost:3000/api/reports?range=today&churchId=${church.churchId}`;
    expect((await (await reports(new NextRequest(url))).json()).totalOrders).toBe(1);
    const csv = await (
      await exportOrders(new NextRequest("http://localhost:3000/api/orders/export?range=today"))
    ).text();
    expect(csv.split("\r\n")).toHaveLength(2);
  });

  async function asAdmin(church: Church) {
    const user = await makeUser("zone-admin");
    const { churchId } = church;
    await raw.membership.create({ data: { userId: user.id, churchId, roles: ["ADMIN"] } });
    mocks.session = await sessionFor(user.id);
  }

  it("dates the audit log and the webhook events on the church's clock", async () => {
    const church = await churchIn(TOKYO);
    await asAdmin(church);
    const { churchId } = church;
    // New Year's noon in Tokyo, and still the old year west of it.
    const createdAt = new Date("2026-01-01T03:00:00Z");
    await raw.auditLog.create({
      data: { churchId, action: "test", resource: "order", createdAt },
    });
    await raw.webhookEvent.create({
      data: {
        churchId,
        provider: "stripe",
        eventId: `evt-zone-${churchId}`,
        eventType: "test",
        payload: {},
        signatureValid: true,
        createdAt,
      },
    });
    expect(JSON.stringify(await AuditLogPage())).toContain("Jan 1, 2026");
    expect(JSON.stringify(await WebhooksPage())).toContain("Jan 1, 2026, 12:00 PM");
  });

  it("reads a sale's opening and closing times on the church's clock", async () => {
    const church = await churchIn(TOKYO);
    await asAdmin(church);
    const { churchId, catalogId } = church;
    const patch = (body: unknown) =>
      editCatalog(
        new NextRequest("http://localhost:3000/api", {
          method: "PATCH",
          body: JSON.stringify(body),
        }),
        params({ catalogId }),
      );
    const saved = (id: string) => raw.catalog.findUniqueOrThrow({ where: { id } });

    expect((await patch({ closesAt: "2030-06-01T18:00" })).status).toBe(200);
    expect((await saved(catalogId)).closesAt?.toISOString()).toBe("2030-06-01T09:00:00.000Z");
    // A value that says its offset is taken as it stands, as before.
    expect((await patch({ opensAt: "2030-01-01T12:00:00.000Z" })).status).toBe(200);
    expect((await saved(catalogId)).opensAt?.toISOString()).toBe("2030-01-01T12:00:00.000Z");
    expect((await patch({ closesAt: "tomorrow" })).status).toBe(400);

    const res = await newFundraiser(
      post("/api/fundraisers", {
        churchId,
        name: "Fry",
        closesAt: "2030-06-01T18:00",
        items: [{ name: "Fish", price: 500 }],
      }),
    );
    expect(res.status).toBe(201);
    const made = await raw.catalog.findFirstOrThrow({ where: { churchId, name: "Fry" } });
    expect(made.closesAt?.toISOString()).toBe("2030-06-01T09:00:00.000Z");
  });
});
