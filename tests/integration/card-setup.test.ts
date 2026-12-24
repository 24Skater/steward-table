import { GET as paymentConfig } from "@/app/api/storefront/[churchSlug]/payment-config/route";
import { POST as checkout } from "@/app/api/storefront/stripe/checkout/route";
import { StripeSettingsForm } from "@/components/settings/stripe-settings-form";
import { encrypt } from "@/lib/crypto/aes";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { type Church, cleanUp, makeChurch, params, post, raw } from "./two-churches";

// Nothing here may reach Stripe: a refused checkout never creates a session.
vi.mock("stripe", () => ({
  default: function Stripe() {
    const sessions = { create: async () => ({ id: "cs_test", url: "https://pay.test/s" }) };
    return { checkout: { sessions } };
  },
}));

describe.skipIf(!process.env.DATABASE_URL)("card payment setup", () => {
  let church: Church;

  beforeAll(async () => {
    process.env.ENCRYPTION_KEY ||= "0".repeat(64);
    church = await makeChurch();
    await addKey("stripe", "sk_test_x");
  });
  afterAll(cleanUp);

  const addKey = (provider: string, value: string) =>
    raw.apiKey.create({
      data: {
        churchId: church.churchId,
        provider,
        label: provider,
        encrypted: new Uint8Array(encrypt(value)),
      },
    });

  const offered = async () => {
    const res = await paymentConfig(post("/x"), params({ churchSlug: church.slug }));
    return (await res.json()).stripeEnabled as boolean;
  };

  const payByCard = () =>
    checkout(
      post("/api/storefront/stripe/checkout", {
        churchSlug: church.slug,
        customerName: "Guest",
        items: [{ itemId: church.itemId, catalogId: church.catalogId, quantity: 1, modifiers: [] }],
        expectedTotal: 1000,
      }),
    );

  it("is not offered or accepted until the webhook secret is saved", async () => {
    expect(await offered()).toBe(false);
    const refused = await payByCard();
    expect(refused.status).toBe(503);
    expect((await refused.json()).error).toContain("another way to pay");
    expect(await raw.order.count({ where: { churchId: church.churchId } })).toBe(0);

    await addKey("stripe_webhook", "whsec_x");

    expect(await offered()).toBe(true);
    expect((await payByCard()).status).toBe(200);
  });

  const settingsPage = (hasSecretKey: boolean, hasWebhookSecret: boolean) =>
    renderToStaticMarkup(
      createElement(StripeSettingsForm, {
        hasPublishableKey: hasSecretKey,
        hasSecretKey,
        hasWebhookSecret,
      }),
    );

  it("tells the administrator what is missing", () => {
    expect(settingsPage(true, false)).toContain("The webhook secret is missing.");
    expect(settingsPage(true, false)).toContain("/api/webhooks/stripe");
    expect(settingsPage(false, false)).toContain("secret key and webhook secret are missing");
    expect(settingsPage(true, true)).not.toContain("Card payment is off");
  });
});
