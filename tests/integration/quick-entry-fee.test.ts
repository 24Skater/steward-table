import { POST as staffEntry } from "@/app/api/fundraisers/[catalogId]/orders/route";
import { POST as volunteerEntry } from "@/app/api/v/[token]/orders/route";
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

const mocks = vi.hoisted(() => ({ session: null as unknown }));
vi.mock("@/lib/auth", () => ({ auth: async () => mocks.session }));
vi.mock("@/lib/notifications/email", () => ({
  sendOrderNotification: vi.fn(),
  sendStaffNewOrderEmail: vi.fn(),
}));

describe.skipIf(!process.env.DATABASE_URL)("delivery fee in quick entry", () => {
  let church: Church;
  let token: string;
  let count = 0;

  beforeAll(async () => {
    church = await makeChurch();
    const { churchId, catalogId } = church;
    const user = await makeUser("staff");
    await raw.membership.create({ data: { userId: user.id, churchId, roles: ["STAFF"] } });
    mocks.session = await sessionFor(user.id);
    ({ token } = await createVolunteerLink({ churchId, catalogId, createdById: user.id }));
  });
  afterAll(async () => {
    await raw.volunteerLink.deleteMany({ where: { churchId: church.churchId } });
    await cleanUp();
  });

  const entry = (over: Record<string, unknown> = {}) => ({
    volunteerName: "Vera",
    customerName: "Guest",
    phone: "555 000 1111",
    fulfillment: "DELIVERY",
    deliveryAddress: { line1: "1 St", city: "T", region: "R", postalCode: "00000", country: "US" },
    clientRequestId: `fee-${++count}-${Date.now()}`,
    items: [
      {
        itemId: church.itemId,
        catalogId: church.catalogId,
        itemName: "Plate",
        quantity: 2,
        basePrice: 1000,
        modifiers: [],
        totalPrice: 2000,
      },
    ],
    ...over,
  });

  async function saved(res: Response) {
    expect(res.status).toBe(201);
    const { orderId } = await res.json();
    return raw.order.findUniqueOrThrow({
      where: { id: orderId },
      include: { payments: true, deliveryInfo: true },
    });
  }
  const byStaff = async (over?: Record<string, unknown>) =>
    saved(await staffEntry(post("/api", entry(over)), params({ catalogId: church.catalogId })));
  const byVolunteer = async (over?: Record<string, unknown>) =>
    saved(await volunteerEntry(post("/api", entry(over)), params({ token })));

  it.each([
    ["staff", byStaff],
    ["a volunteer", byVolunteer],
  ])("charges the zone's fee on a delivery taken by %s", async (_who, take) => {
    const order = await take({ markPaidCash: true });
    expect(order.total).toBe(2300);
    expect(order.payments[0]?.amount).toBe(2300);
    expect(order.deliveryInfo?.zoneId).toBe(church.zoneId);
  });

  it("lets staff take the fee off, and nobody else", async () => {
    expect((await byStaff({ waiveDeliveryFee: true })).total).toBe(2000);
    expect((await byVolunteer({ waiveDeliveryFee: true })).total).toBe(2300);
  });

  it("uses a named zone only if it serves the postcode", async () => {
    const zone = (name: string, feeCents: number, postalCodes: string[]) =>
      raw.deliveryZone.create({
        data: { churchId: church.churchId, name, feeCents, postalCodes },
      });
    const cheap = await zone("Zz cheap", 100, ["11111"]);
    const also = await zone("Zz also", 500, ["00000"]);
    try {
      expect((await byVolunteer({ zoneId: cheap.id })).total).toBe(2300);
      const named = await byStaff({ zoneId: also.id });
      expect([named.total, named.deliveryInfo?.zoneId]).toEqual([2500, also.id]);
    } finally {
      await raw.deliveryZone.deleteMany({ where: { id: { in: [cheap.id, also.id] } } });
    }
  });

  it("charges nothing where no zone serves the postcode, or for pickup", async () => {
    const elsewhere = { line1: "1 St", city: "T", region: "R", postalCode: "99999", country: "US" };
    expect((await byStaff({ deliveryAddress: elsewhere })).total).toBe(2000);
    expect((await byStaff({ fulfillment: "PICKUP" })).total).toBe(2000);
  });
});
