import VerifyPage from "@/app/(storefront)/[churchSlug]/auth/verify/page";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { type Church, cleanUp, makeChurch, raw } from "./two-churches";

const mocks = vi.hoisted(() => ({ link: vi.fn() }));
vi.mock("@/lib/auth", () => ({ auth: async () => null }));
vi.mock("@/lib/auth/create-phone-session", () => ({
  verifyMagicLinkToken: async () => true,
  findOrCreateUserByPhone: async () => "phone-user",
  createDatabaseSession: async () => "session",
  linkCustomerToUser: mocks.link,
}));
vi.mock("next/headers", () => ({ cookies: async () => ({ set: () => {} }) }));
vi.mock("next/navigation", () => ({ redirect: () => null }));

describe.skipIf(!process.env.DATABASE_URL)("sign-in link from an order", () => {
  let church: Church;
  let orderId: string;
  let customerId: string;

  beforeAll(async () => {
    church = await makeChurch();
    customerId = (
      await raw.customer.create({
        data: { churchId: church.churchId, name: "Guest", phone: "5550001" },
      })
    ).id;
    orderId = (
      await raw.order.create({
        data: {
          churchId: church.churchId,
          catalogId: church.catalogId,
          customerId,
          number: 1,
          channel: "ONLINE",
          fulfillment: "PICKUP",
          status: "SUBMITTED",
          currency: "USD",
          subtotal: 0,
          tax: 0,
          total: 0,
          receiptLanguageVersion: 1,
        },
      })
    ).id;
  });
  afterAll(cleanUp);

  const open = (phone: string) =>
    VerifyPage({
      params: Promise.resolve({ churchSlug: church.slug }),
      searchParams: Promise.resolve({ token: "t", phone, orderId }),
    });

  it("gives the order's customer only to the phone on the order", async () => {
    await open("5559999");
    expect(mocks.link).not.toHaveBeenCalled();

    await open("5550001");
    expect(mocks.link).toHaveBeenCalledWith(customerId, "phone-user");
  });

  it("does not claim an order for a link opened under another church", async () => {
    mocks.link.mockClear();
    const other = await makeChurch();
    await VerifyPage({
      params: Promise.resolve({ churchSlug: other.slug }),
      searchParams: Promise.resolve({ token: "t", phone: "5550001", orderId }),
    });
    expect(mocks.link).not.toHaveBeenCalled();
  });
});
