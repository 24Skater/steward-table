import { GET as sweep } from "@/app/api/cron/no-show-sweep/route";
import { POST as provision } from "@/app/api/internal/provision/route";
import { POST as checkoutSession } from "@/app/api/payments/checkout-session/route";
import { POST as cancel } from "@/app/api/storefront/orders/[orderId]/cancel/route";
import { POST as guestOrder } from "@/app/api/storefront/orders/route";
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
vi.mock("@/lib/payments", () => ({
  getPaymentAdapter: () => ({ createCheckoutSession: mocks.checkout }),
}));

describe.skipIf(!process.env.DATABASE_URL)("guests, the scheduler and the console", () => {
  let church: Church;
  const token = "stw_svc_table_integration";

  beforeAll(async () => {
    process.env.NEXTAUTH_SECRET = "test-secret";
    process.env.PLATFORM_SERVICE_TOKEN = token;
    church = await makeChurch();
    await raw.apiKey.create({
      data: {
        churchId: church.churchId,
        provider: "stripe",
        label: "k",
        encrypted: Buffer.from("x"),
        isLive: true,
      },
    });
    mocks.checkout.mockResolvedValue({ url: "https://pay.test/s" });
  });
  afterAll(async () => {
    await raw.apiKey.deleteMany({ where: { churchId: church.churchId } });
    await cleanUp();
  });

  /** Places a guest order; returns its id and the cookie the browser is given. */
  async function placeOrder() {
    mocks.session = null;
    const res = await guestOrder(
      post("/api/storefront/orders", {
        churchSlug: church.slug,
        customerName: "Guest",
        items: [
          {
            itemId: church.itemId,
            catalogId: church.catalogId,
            itemName: "Plate",
            quantity: 1,
            modifiers: [],
          },
        ],
      }),
    );
    const { orderId } = (await res.json()) as { orderId: string };
    const cookie = (res.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    return { orderId, cookie };
  }

  const cancelWith = (orderId: string, cookie?: string) =>
    cancel(
      post(`/api/storefront/orders/${orderId}/cancel`, undefined, cookie ? { cookie } : {}),
      params({ orderId }),
    );

  const payWith = (orderId: string, cookie?: string) =>
    checkoutSession(post("/api/payments/checkout-session", { orderId }, cookie ? { cookie } : {}));

  it("lets only the guest who placed an order cancel it", async () => {
    const first = await placeOrder();
    const second = await placeOrder();

    expect((await cancelWith(first.orderId)).status).toBe(403);
    expect((await cancelWith(first.orderId, second.cookie)).status).toBe(403);
    const forged = `${first.cookie.split("=")[0]}=forged`;
    expect((await cancelWith(first.orderId, forged)).status).toBe(403);
    expect((await cancelWith(first.orderId, first.cookie)).status).toBe(200);
  });

  it("lets a signed-in customer cancel their own order from another device", async () => {
    const { orderId } = await placeOrder();
    const user = await makeUser("customer");
    const order = await raw.order.findUniqueOrThrow({ where: { id: orderId } });
    await raw.customer.update({ where: { id: order.customerId }, data: { userId: user.id } });
    mocks.session = await sessionFor(user.id);

    expect((await cancelWith(orderId)).status).toBe(200);
  });

  it("starts a payment only for the guest who placed the order", async () => {
    const { orderId, cookie } = await placeOrder();
    mocks.checkout.mockClear();

    expect((await payWith(orderId)).status).toBe(403);
    expect(mocks.checkout).not.toHaveBeenCalled();
    expect((await payWith(orderId, cookie)).status).toBe(200);
  });

  it("does not start a payment for a canceled order", async () => {
    const { orderId, cookie } = await placeOrder();
    await cancelWith(orderId, cookie);

    expect((await payWith(orderId, cookie)).status).toBe(409);
  });

  it("runs the no-show sweep only with the configured secret", async () => {
    const call = (auth?: string) =>
      sweep(
        new (class extends Request {})("http://t/", {
          headers: auth ? { authorization: auth } : {},
        }) as never,
      );

    process.env.CRON_SECRET = "";
    expect((await call()).status).toBe(401);
    expect((await call("Bearer ")).status).toBe(401);
    process.env.CRON_SECRET = "s3cret";
    expect((await call("Bearer s3cret")).status).toBe(200);
  });

  it("cancels an order nobody picked up", async () => {
    const { orderId } = await placeOrder();
    await raw.order.update({
      where: { id: orderId },
      data: { status: "AWAITING_PICKUP", updatedAt: new Date(0) },
    });
    process.env.CRON_SECRET = "s3cret";

    const res = await sweep(
      new Request("http://t/", { headers: { authorization: "Bearer s3cret" } }) as never,
    );

    expect(res.status).toBe(200);
    const order = await raw.order.findUniqueOrThrow({ where: { id: orderId } });
    expect(order.status).toBe("CANCELED");
  });

  const provisionAs = (orgId: string, slug: string) =>
    provision(
      post(
        "/api/internal/provision",
        { orgId, slug, organizationName: "Test" },
        { authorization: `Bearer ${token}` },
      ),
    );

  it("says a deleted church is deleted, and does not restore it", async () => {
    const gone = await makeChurch(crypto.randomUUID());
    await raw.church.update({ where: { id: gone.churchId }, data: { deletedAt: new Date() } });

    const same = await provisionAs(gone.churchId, gone.slug);
    const other = await provisionAs(crypto.randomUUID(), gone.slug);

    expect(same.status).toBe(409);
    expect(await same.json()).toMatchObject({ state: "failed", error: "church_deleted" });
    expect(other.status).toBe(409);
    expect(await other.json()).toMatchObject({ error: "slug_taken" });
    const row = await raw.church.findUniqueOrThrow({ where: { id: gone.churchId } });
    expect(row.deletedAt).not.toBeNull();
  });
});
