import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { type Church, cleanUp, makeChurch, makeUser, raw } from "./two-churches";

const send = vi.hoisted(() => {
  process.env.RESEND_API_KEY = "re_test";
  return vi.fn();
});
// No test here reaches Resend.
vi.mock("resend", () => ({ Resend: vi.fn(() => ({ emails: { send } })) }));

import {
  sendOrderNotification,
  sendStaffNewOrderEmail,
  sendWelcomeEmail,
} from "@/lib/notifications/email";

const LINK = '<a href="https://evil.example">Refund</a>';
const ESCAPED = "&lt;a href=&quot;https://evil.example&quot;&gt;Refund&lt;/a&gt;";

describe.skipIf(!process.env.DATABASE_URL)("names in emails", () => {
  let church: Church;
  let orderId: string;
  let ownerId: string;

  beforeAll(async () => {
    church = await makeChurch();
    const { churchId } = church;
    await raw.church.update({
      where: { id: churchId },
      data: {
        name: `Church ${LINK}`,
        settings: { update: { brandTokens: { emailStaffOnNewOrder: true } } },
      },
    });
    ownerId = (await makeUser(LINK)).id;
    await raw.membership.create({ data: { userId: ownerId, churchId, roles: ["OWNER"] } });
    const customer = await raw.customer.create({
      data: { churchId, name: `Guest ${LINK}`, phone: LINK, email: "guest@example.org" },
    });
    const order = await raw.order.create({
      data: {
        churchId,
        customerId: customer.id,
        number: 1,
        catalogId: church.catalogId,
        channel: "ONLINE",
        currency: "USD",
        receiptLanguageVersion: 1,
        fulfillment: "PICKUP",
        subtotal: 1000,
        total: 1000,
        items: {
          create: {
            itemId: church.itemId,
            itemName: `Plate ${LINK}`,
            quantity: 1,
            unitPrice: 1000,
            subtotal: 1000,
            total: 1000,
            modifierSnapshot: [],
          },
        },
      },
    });
    orderId = order.id;
  });
  beforeEach(() => {
    send.mockReset().mockResolvedValue({ data: { id: "email" } });
  });
  afterAll(async () => {
    await raw.emailLog.deleteMany({ where: { churchId: church.churchId } });
    await cleanUp();
  });

  it.each([
    ["a confirmed order", () => sendOrderNotification(orderId, "CONFIRMED"), 4],
    ["a ready order", () => sendOrderNotification(orderId, "READY"), 3],
    ["staff about a new order", () => sendStaffNewOrderEmail(orderId), 4],
    ["a new user", () => sendWelcomeEmail(ownerId), 1],
  ])("cannot add HTML to the email for %s", async (_what, deliver, names) => {
    await deliver();

    expect(send).toHaveBeenCalledTimes(1);
    const { html } = send.mock.calls[0]?.[0] as { html: string };
    expect(html).not.toContain(LINK);
    expect(html.split(ESCAPED)).toHaveLength(names + 1);
  });
});
