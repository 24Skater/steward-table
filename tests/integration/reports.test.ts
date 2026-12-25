import { GET as exportOrders } from "@/app/api/orders/export/route";
import { GET as reports } from "@/app/api/reports/route";
import type { Role } from "@prisma/client";
import { NextRequest } from "next/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { type Church, cleanUp, makeChurch, makeUser, raw, sessionFor } from "./two-churches";

const mocks = vi.hoisted(() => ({ session: null as unknown }));
vi.mock("@/lib/auth", () => ({ auth: async () => mocks.session }));

describe.skipIf(!process.env.DATABASE_URL)("reports", () => {
  let church: Church;
  const people: Record<string, string> = {};

  beforeAll(async () => {
    church = await makeChurch();
    const { churchId } = church;
    for (const [name, roles] of [
      ["staff", ["STAFF"]],
      ["admin", ["ADMIN"]],
      ["viewer", ["VIEWER"]],
      ["both", ["STAFF", "VIEWER"]],
    ] as [string, Role[]][]) {
      const user = await makeUser(name);
      await raw.membership.create({ data: { userId: user.id, churchId, roles } });
      people[name] = user.id;
    }
    const customer = await raw.customer.create({ data: { churchId, name: "Guest" } });
    // Eight days ago is another day, whatever the hour.
    for (const [number, itemName, ago] of [
      [1, "Today's", 0],
      [2, "Older", 8],
    ] as const) {
      await raw.order.create({
        data: {
          churchId,
          catalogId: church.catalogId,
          customerId: customer.id,
          number,
          channel: "ONLINE",
          fulfillment: "PICKUP",
          status: "COMPLETED",
          currency: "USD",
          subtotal: 1000,
          tax: 0,
          total: 1000,
          receiptLanguageVersion: 1,
          createdAt: new Date(Date.now() - ago * 86_400_000),
          items: {
            create: {
              itemName,
              quantity: 1,
              unitPrice: 1000,
              modifierSnapshot: [],
              subtotal: 1000,
              total: 1000,
            },
          },
        },
      });
    }
  });
  afterAll(cleanUp);

  async function get(who: string, route: typeof reports, query: string) {
    mocks.session = await sessionFor(people[who] as string);
    return route(new NextRequest(`http://localhost:3000/api?${query}`));
  }
  const report = (who: string, range?: string) =>
    get(who, reports, `churchId=${church.churchId}${range ? `&range=${range}` : ""}`);

  it("gives staff today and nothing longer", async () => {
    expect((await report("staff", "week")).status).toBe(403);
    expect((await report("staff", "month")).status).toBe(403);
    for (const range of [undefined, "today"]) {
      const res = await report("staff", range);
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.totalOrders).toBe(1);
      expect(body.topItems).toEqual([{ itemName: "Today's", count: 1 }]);
    }
  });

  // The test above cannot tell today's items from the week's on the week's first day.
  it("leaves the rest of the week out of staff's top items", async () => {
    const mine = await makeChurch();
    const { churchId } = mine;
    await raw.membership.create({
      data: { userId: people.staff as string, churchId, roles: ["STAFF"] },
    });
    const customer = await raw.customer.create({ data: { churchId, name: "Guest" } });
    for (const [number, itemName, day] of [
      [1, "Tuesday's", "2020-06-02"],
      [2, "Thursday's", "2020-06-04"],
    ] as const) {
      await raw.order.create({
        data: {
          churchId,
          catalogId: mine.catalogId,
          customerId: customer.id,
          number,
          channel: "ONLINE",
          fulfillment: "PICKUP",
          status: "COMPLETED",
          currency: "USD",
          subtotal: 1000,
          tax: 0,
          total: 1000,
          receiptLanguageVersion: 1,
          createdAt: new Date(`${day}T17:00:00Z`),
          items: {
            create: {
              itemName,
              quantity: 1,
              unitPrice: 1000,
              modifierSnapshot: [],
              subtotal: 1000,
              total: 1000,
            },
          },
        },
      });
    }
    // Only the clock is faked: the database still needs real timers.
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2020-06-04T18:00:00Z") });
    try {
      const res = await get("staff", reports, `churchId=${churchId}`);
      expect((await res.json()).topItems).toEqual([{ itemName: "Thursday's", count: 1 }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(["admin", "viewer", "both"])("gives %s the longer ranges", async (who) => {
    expect((await report(who, "week")).status).toBe(200);
    expect((await report(who, "month")).status).toBe(200);
  });

  it("refuses to export a status there is not", async () => {
    const run = (query: string) => get("admin", exportOrders as typeof reports, query);
    expect((await run("status=LOST")).status).toBe(400);
    expect((await run("status=COMPLETED&range=all")).status).toBe(200);
    expect((await run("range=all")).status).toBe(200);
  });
});
