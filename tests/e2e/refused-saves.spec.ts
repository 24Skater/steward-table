import { type Locator, type Page, expect, test } from "@playwright/test";
import { PrismaClient } from "@prisma/client";
import bcrypt from "bcryptjs";

// Needs the demo churches (`pnpm db:seed:multi`) and DATABASE_URL. Every refusal and
// lost connection is staged in the browser, so no order, price or item changes.

const OWNER = "owner@gracefellowship.demo";
const DRIVER = "refusals-driver@gracefellowship.demo";
const PASSWORD = "demo1234";
const NO_ANSWER = "No answer from the server.";
const READ_ONLY = "Your church's account is read-only";

test.use({ actionTimeout: 20_000 });

test.beforeAll(async () => {
  const db = new PrismaClient();
  const church = await db.church.findFirstOrThrow({ where: { slug: "grace-fellowship" } });
  const passwordHash = await bcrypt.hash(PASSWORD, 10);
  const user = await db.user.upsert({
    where: { email: DRIVER },
    update: { passwordHash },
    create: { email: DRIVER, name: "Refusals Driver", passwordHash },
  });
  await db.membership.upsert({
    where: { userId_churchId: { userId: user.id, churchId: church.id } },
    update: { roles: ["DRIVER"], status: "ACTIVE" },
    create: { userId: user.id, churchId: church.id, roles: ["DRIVER"], status: "ACTIVE" },
  });
  const like = await db.order.findFirstOrThrow({ where: { churchId: church.id, number: 1002 } });
  for (const [number, driverId] of [
    [9001, null],
    [9002, user.id],
  ] as const) {
    await db.order.deleteMany({ where: { churchId: church.id, number } });
    await db.order.create({
      data: {
        churchId: church.id,
        catalogId: like.catalogId,
        customerId: like.customerId,
        number,
        channel: "ONLINE",
        fulfillment: "DELIVERY",
        status: "READY",
        currency: "USD",
        subtotal: 100,
        tax: 0,
        tip: 0,
        total: 100,
        receiptLanguageVersion: 1,
        deliveryInfo: {
          create: {
            driverId,
            recipientName: "Demo",
            phone: "555-0100",
            line1: "1 Demo St",
            city: "Demoville",
            region: "TX",
            postalCode: "00000",
            country: "US",
          },
        },
      },
    });
  }
  // "Mark All Ready" appears only with two orders in the kitchen.
  await db.order.deleteMany({ where: { churchId: church.id, number: 9003 } });
  await db.order.create({
    data: {
      churchId: church.id,
      catalogId: like.catalogId,
      customerId: like.customerId,
      number: 9003,
      channel: "ONLINE",
      fulfillment: "PICKUP",
      status: "IN_KITCHEN",
      currency: "USD",
      subtotal: 100,
      tax: 0,
      tip: 0,
      total: 100,
      receiptLanguageVersion: 1,
    },
  });
  const group = { churchId: church.id, name: "Refusals group" };
  if (!(await db.modifierGroup.findFirst({ where: group }))) {
    await db.modifierGroup.create({ data: group });
  }
  await db.$disconnect();
});

async function signIn(page: Page, email = OWNER) {
  await page.goto("/auth/sign-in");
  await page.getByLabel("Email").first().fill(email);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: /^sign in$/i }).click();
  await page.waitForURL((url) => !url.pathname.includes("/auth/sign-in"));
}

/** Answers every change to `url` with a refusal, or drops the connection. Reads go through. */
async function fail(page: Page, url: RegExp, how: "refused" | "lost") {
  await page.unroute(url);
  await page.route(url, (route) => {
    if (route.request().method() === "GET") return route.fallback();
    if (how === "lost") return route.abort();
    return route.fulfill({ status: 402, json: { error: "subscription_required" } });
  });
}

/** The words the page announces; Next's own empty route announcer is left out. */
const alerted = (page: Page, text: string | RegExp): Locator =>
  page.getByRole("alert").filter({ hasText: text });

async function fitsNarrow(page: Page) {
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
}

test("kitchen: a refused Mark Ready stays on screen and says so", async ({ page }) => {
  test.slow();
  await page.setViewportSize({ width: 320, height: 720 });
  await signIn(page);
  await page.goto("/kitchen");
  if (!/\/kitchen\/.+/.test(page.url())) await page.locator('a[href^="/kitchen/"]').first().click();
  const ticket = page.getByRole("article", { name: "Order #1001" });
  const ready = ticket.getByRole("button", { name: "Mark order #1001 as ready" });

  await fail(page, /\/api\/orders\/[^/]+\/ready$/, "refused");
  await ready.click();
  await expect(alerted(page, "Could not mark order #1001 ready.")).toContainText(READ_ONLY);
  // A cook who was looking away must still find it.
  await page.waitForTimeout(6000);
  await expect(alerted(page, "#1001")).toBeVisible();
  await expect(ready).toBeEnabled();
  await fitsNarrow(page);

  await fail(page, /\/api\/orders\/[^/]+\/ready$/, "lost");
  await ready.click();
  await expect(alerted(page, "#1001")).toContainText(NO_ANSWER);
  await expect(ready).toBeEnabled();

  await page.getByRole("button", { name: "Dismiss" }).click();
  await fail(page, /\/api\/orders\/bulk-status$/, "refused");
  await page.getByRole("button", { name: /^Mark all .* as ready$/ }).click();
  await expect(alerted(page, "Nothing was changed")).toBeVisible();
  await expect(ticket).toBeVisible();
});

test("orders: a refused next step or driver is said, and can be tried again", async ({ page }) => {
  test.slow();
  await signIn(page);
  await page.goto("/orders");
  const row = page.getByRole("row").filter({ hasText: "#1002" });
  const confirm = row.getByRole("button", { name: "Confirm" });
  const status = /\/api\/orders\/[^/]+\/status$/;
  for (const [how, words] of [
    ["refused", READ_ONLY],
    ["lost", NO_ANSWER],
  ] as const) {
    await fail(page, status, how);
    await confirm.click();
    await expect(alerted(page, "Could not update order #1002.")).toContainText(words);
    await expect(confirm).toBeEnabled();
  }

  await fail(page, /\/api\/orders\/[^/]+\/driver$/, "refused");
  const driver = row.getByRole("combobox");
  await driver.selectOption({ label: "Refusals Driver" });
  await expect(alerted(page, "driver")).toContainText(READ_ONLY);
  await expect(driver).toHaveValue("");

  await row.getByRole("link", { name: "View" }).click();
  await page.waitForURL(/\/orders\/.+/);
  await fail(page, status, "refused");
  await page.getByRole("button", { name: "Confirm", exact: true }).click();
  await expect(alerted(page, "Could not update order #1002.")).toContainText(READ_ONLY);
  await expect(page.getByRole("button", { name: "Confirm", exact: true })).toBeEnabled();

  const assign = page.getByRole("combobox");
  await assign.selectOption({ label: "Refusals Driver" });
  await expect(alerted(page, "driver")).toContainText(READ_ONLY);
  await expect(assign).toHaveValue("");
});

test("orders at 320px: the card's button comes back after a refusal", async ({ page }) => {
  test.slow();
  await page.setViewportSize({ width: 320, height: 720 });
  await signIn(page);
  await page.goto("/orders");
  await fail(page, /\/api\/orders\/[^/]+\/status$/, "refused");
  // Other tests place orders too, so ask for this card's own button.
  const card = page.locator('div[role="button"]').filter({ hasText: "#1002" });
  const confirm = card.getByRole("button", { name: "Confirm" });
  await confirm.click();
  await expect(alerted(page, "Could not update order #1002.")).toBeVisible();
  await expect(confirm).toBeEnabled();
  await expect(page).toHaveURL(/\/orders$/);
  await fitsNarrow(page);
});

test("menu: a refused price or status change is said, and nothing moves", async ({ page }) => {
  test.slow();
  await signIn(page);
  await page.goto("/menu");
  const pick = page.getByRole("checkbox", { name: /^Select (?!all)/ }).first();
  await pick.check();

  await fail(page, /\/api\/menu\/items\/bulk$/, "refused");
  const bar = page.locator("div.fixed").filter({ hasText: "selected" });
  await bar.getByRole("button", { name: "Deactivate" }).click();
  await expect(alerted(page, "Could not change the selected items.")).toContainText(READ_ONLY);
  await expect(bar.getByRole("button", { name: "Deactivate" })).toBeEnabled();

  await bar.getByRole("button", { name: "Set price" }).click();
  const dialog = page.getByRole("dialog");
  await dialog.getByRole("spinbutton").fill("9.99");
  await dialog.getByRole("button", { name: "Apply" }).click();
  await expect(dialog.getByRole("alert")).toContainText("Could not change the selected items.");
  await expect(dialog.getByRole("button", { name: "Apply" })).toBeEnabled();
});

test("catalog: refused availability and price changes show the old value", async ({ page }) => {
  test.slow();
  await signIn(page);
  await page.goto("/catalog");
  await page.locator('main a[href^="/catalog/"]').first().click();
  await fail(page, /\/api\/catalogs\/[^/]+\/items\?/, "refused");

  const toggle = page.getByRole("button", { name: /click to mark (un)?available/ }).first();
  const label = await toggle.getAttribute("aria-label");
  await toggle.click();
  await expect(alerted(page, "Could not change availability")).toContainText(READ_ONLY);
  await expect(toggle).toHaveAttribute("aria-label", label as string);

  const price = page.getByTitle("Click to edit price override").first();
  const before = await price.textContent();
  await price.click();
  await page.locator('input[type="number"]').fill("99.00");
  await page.keyboard.press("Enter");
  await expect(alerted(page, "Could not save the price")).toContainText(READ_ONLY);
  await expect(price).toHaveText(before as string);
});

test("modifier groups: a refused delete leaves the group there", async ({ page }) => {
  test.slow();
  await signIn(page);
  await page.goto("/modifier-groups");
  await fail(page, /\/api\/modifier-groups\/[^/]+$/, "refused");
  page.on("dialog", (d) => d.accept());
  await page.getByTitle("Delete group").first().click();
  await expect(alerted(page, "Could not delete")).toContainText(READ_ONLY);
  await expect(page.getByText("Refusals group", { exact: true })).toBeVisible();
});

test("driver: a refused claim is not reported as taken by someone else", async ({ page }) => {
  test.slow();
  await page.setViewportSize({ width: 320, height: 720 });
  await signIn(page, DRIVER);
  await page.goto("/d");

  await fail(page, /\/api\/orders\/[^/]+\/claim$/, "lost");
  const claim = page.getByRole("button", { name: "Claim" }).first();
  await claim.click();
  await expect(alerted(page, "Could not claim order #9001.")).toContainText(NO_ANSWER);
  await expect(page.getByText("claimed by someone else")).toBeHidden();
  await expect(claim).toBeEnabled();

  await fail(page, /\/api\/orders\/[^/]+\/deliver$/, "refused");
  const pickedUp = page.getByRole("button", { name: "Picked up" }).first();
  await pickedUp.click();
  await expect(alerted(page, "Could not update order #9002.")).toContainText(READ_ONLY);
  await expect(pickedUp).toBeEnabled();
  await fitsNarrow(page);
});
