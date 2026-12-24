import CustomerPage from "@/app/(dashboard)/customers/[customerId]/page";
import CustomersPage from "@/app/(dashboard)/customers/page";
import DeliveriesPage from "@/app/(dashboard)/deliveries/page";
import DriversPage from "@/app/(dashboard)/drivers/page";
import OrderPage from "@/app/(dashboard)/orders/[orderId]/page";
import PrintOrderPage from "@/app/(dashboard)/orders/[orderId]/print/page";
import RefundsPage from "@/app/(dashboard)/orders/[orderId]/refunds/page";
import OrdersPage from "@/app/(dashboard)/orders/page";
import KitchenPrintPage from "@/app/(kitchen)/kitchen/print/page";
import { GET as customerOrders } from "@/app/api/customers/[customerId]/orders/route";
import { GET as lookup } from "@/app/api/customers/lookup/route";
import { GET as customers } from "@/app/api/customers/route";
import { GET as exportOrders } from "@/app/api/orders/export/route";
import { GET as orderStream } from "@/app/api/sse/orders/route";
import type { Role } from "@/lib/auth/types";
import { NextRequest } from "next/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  type Church,
  cleanUp,
  makeChurch,
  makeUser,
  params,
  raw,
  sessionFor,
} from "./two-churches";

const mocks = vi.hoisted(() => ({ session: null as unknown }));
vi.mock("@/lib/auth", () => ({ auth: async () => mocks.session }));
vi.mock("next/navigation", () => ({
  redirect: (to: string) => {
    throw new Error(`redirect:${to}`);
  },
  notFound: () => {
    throw new Error("notFound");
  },
}));

const ROLES: Role[] = ["STAFF", "COOK", "DRIVER", "VIEWER"];

describe.skipIf(!process.env.DATABASE_URL)("who sees a customer's details", () => {
  let church: Church;
  let orderId: string;
  let customerId: string;
  const users = {} as Record<Role, string>;

  beforeAll(async () => {
    church = await makeChurch();
    const { churchId } = church;
    for (const role of ROLES) {
      users[role] = (await makeUser(role)).id;
      await raw.membership.create({ data: { userId: users[role], churchId, roles: [role] } });
    }
    customerId = (
      await raw.customer.create({ data: { churchId, name: "Private Person", phone: "5550100" } })
    ).id;
    orderId = (
      await raw.order.create({
        data: {
          churchId,
          customerId,
          number: 1,
          catalogId: church.catalogId,
          channel: "ONLINE",
          currency: "USD",
          receiptLanguageVersion: 1,
          fulfillment: "PICKUP",
          subtotal: 1000,
          total: 1000,
        },
      })
    ).id;
  });
  afterAll(cleanUp);

  const request = (path: string) => new NextRequest(`http://localhost${path}`);
  const id = () => params({ orderId });

  const pages: [string, Role[], () => Promise<unknown>][] = [
    ["orders", ["STAFF"], () => OrdersPage({ searchParams: Promise.resolve({}) })],
    ["an order", ["STAFF"], () => OrderPage(id())],
    ["a printed order", ["STAFF"], () => PrintOrderPage(id())],
    ["refunds", ["STAFF"], () => RefundsPage(id())],
    ["customers", ["STAFF"], () => CustomersPage({ searchParams: Promise.resolve({}) })],
    ["a customer", ["STAFF"], () => CustomerPage(params({ customerId }))],
    ["deliveries", ["STAFF"], () => DeliveriesPage()],
    ["drivers", ["STAFF", "DRIVER"], () => DriversPage()],
    ["the printed kitchen list", ["STAFF", "COOK"], () => KitchenPrintPage()],
  ];

  describe.each(pages)("%s", (_what, may, open) => {
    it.each(ROLES)("as %s", async (role) => {
      mocks.session = await sessionFor(users[role]);
      if (may.includes(role)) await expect(open()).resolves.toBeTruthy();
      else await expect(open()).rejects.toThrow("redirect:/");
    });
  });

  it.each([
    [["COOK"], "/kitchen"],
    [["DRIVER"], "/d"],
    [["VIEWER"], "/reports"],
    [["VIEWER", "DRIVER"], "/d"],
    [["DRIVER", "COOK"], "/kitchen"],
  ] satisfies [Role[], string][])("sends %j from the orders list to %s", async (roles, home) => {
    const userId = (await makeUser("several")).id;
    await raw.membership.create({ data: { userId, churchId: church.churchId, roles } });
    mocks.session = await sessionFor(userId);
    const opened = OrdersPage({ searchParams: Promise.resolve({}) });
    await expect(opened).rejects.toThrow(new RegExp(`^redirect:${home}$`));
  });

  it("shows a driver only the deliveries given to them", async () => {
    const { churchId } = church;
    const other = (await makeUser("driver2")).id;
    const deliver = async (number: number, driverId: string) =>
      raw.order.create({
        data: {
          churchId,
          customerId,
          number,
          status: "READY",
          catalogId: church.catalogId,
          channel: "ONLINE",
          currency: "USD",
          receiptLanguageVersion: 1,
          fulfillment: "DELIVERY",
          subtotal: 1000,
          total: 1000,
          deliveryInfo: {
            create: {
              driverId,
              recipientName: "Private Person",
              phone: "5550100",
              line1: "1 Main St",
              city: "Town",
              region: "TX",
              postalCode: "75001",
              country: "US",
            },
          },
        },
      });
    await deliver(21, users.DRIVER);
    await deliver(22, other);

    mocks.session = await sessionFor(users.DRIVER);
    const page = (await DriversPage()) as unknown as {
      props: { children: { props: { orders?: { number: number }[] } }[] };
    };
    expect(page.props.children[1]?.props.orders?.map((o) => o.number)).toEqual([21]);
  });

  const apis: [string, () => Promise<Response>][] = [
    ["the customer list", () => customers(request("/api/customers"))],
    ["phone lookup", () => lookup(request("/api/customers/lookup?phone=5550100555"))],
    ["a customer's orders", () => customerOrders(request("/x"), params({ customerId }))],
    ["the order export", () => exportOrders(request("/api/orders/export"))],
    // Its order ids open the guest's note on the public order page.
    [
      "the new-order stream",
      async () => {
        const gone = new AbortController();
        const res = await orderStream(
          new NextRequest("http://localhost/api/sse/orders", { signal: gone.signal }),
        );
        gone.abort();
        return res;
      },
    ],
  ];

  describe.each(apis)("%s", (_what, ask) => {
    it.each(ROLES)("as %s", async (role) => {
      mocks.session = await sessionFor(users[role]);
      const res = await ask();
      expect(res.status).toBe(role === "STAFF" ? 200 : 403);
    });
  });
});
