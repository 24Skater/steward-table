import { type Page, expect, test } from "@playwright/test";

// These need the two demo churches: `pnpm db:seed:multi`.

const MENU = "/grace-fellowship";

const headerCart = (page: Page) => page.locator("header").getByRole("button", { name: /cart/i });
const card = (page: Page, name: string) =>
  page.getByRole("main").getByRole("button", { name: new RegExp(name) });

async function addHorchata(page: Page) {
  await card(page, "Horchata").click();
}

/** This one has a choice to make, so it opens the item dialog first. */
async function addPupusa(page: Page) {
  await card(page, "Pupusas de Queso").click();
  await page
    .getByRole("dialog")
    .getByRole("button", { name: /to order/i })
    .click();
}

for (const width of [1280, 320]) {
  test(`a guest can order by clicking only, ${width}px wide`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    // The one address a guest is given. Everything after it is a click or a key.
    await page.goto(MENU);
    await expect(card(page, "Horchata")).toBeVisible();

    await addPupusa(page);
    await expect(headerCart(page)).toHaveAccessibleName(/Cart\s*1/);

    await card(page, "Horchata").press("Enter");
    await expect(page.getByRole("status").filter({ hasText: "Horchata" })).toBeAttached();
    await expect(headerCart(page)).toHaveAccessibleName(/Cart\s*2/);

    // The header must still fit the screen and be clickable once something is in the cart.
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      width,
    );
    await headerCart(page).click();
    const drawer = page.getByRole("dialog");
    await page.keyboard.press("Escape");
    await expect(drawer).toBeHidden();
    await expect(headerCart(page)).toBeFocused();
    await headerCart(page).press("Enter");
    await expect(drawer.getByText("Pupusas de Queso")).toBeVisible();
    await expect(drawer.getByText("Horchata")).toBeVisible();
    await drawer.getByRole("button", { name: "Proceed to checkout" }).click();

    await page.getByLabel("Name").fill("Guest Tester");
    // Already chosen: checkout starts on a way to pay the church offers.
    await expect(page.getByRole("button", { name: "Cash on pickup", pressed: true })).toBeVisible();
    await page.getByRole("button", { name: "Cash on pickup" }).click();
    const sent = page.waitForRequest("**/api/storefront/orders");
    await page.getByRole("button", { name: /Place order/ }).click();
    expect((await sent).postDataJSON().clientRequestId).toHaveLength(36);

    await expect(page).toHaveURL(/\/grace-fellowship\/order\/.+/);
    await expect(page.getByText("Order received").first()).toBeVisible();
    await expect(headerCart(page)).toHaveAccessibleName("Cart");
  });
}

test("one church's cart does not show at another", async ({ page }) => {
  await page.goto(MENU);
  await addHorchata(page);
  await expect(headerCart(page)).toHaveAccessibleName(/Cart\s*1/);

  await page.goto("/riverside-chapel/menu");
  await expect(headerCart(page)).toHaveAccessibleName("Cart");

  await page.goto(MENU);
  await expect(headerCart(page)).toHaveAccessibleName(/Cart\s*1/);
});

test("two tabs share one cart without overwriting each other", async ({ page, context }) => {
  await page.goto(MENU);
  const other = await context.newPage();
  await other.goto(MENU);
  await expect(card(other, "Horchata")).toBeVisible();

  await addHorchata(page);
  await expect(headerCart(other)).toHaveAccessibleName(/Cart\s*1/);
  await addPupusa(other);
  await expect(headerCart(page)).toHaveAccessibleName(/Cart\s*2/);
});

test("a card checkout empties the cart only once it is paid", async ({ page }) => {
  await page.goto(MENU);
  await addHorchata(page);
  await expect(headerCart(page)).toHaveAccessibleName(/Cart\s*1/);

  // Where the card processor sends a guest who backs out.
  await page.goto("/grace-fellowship/checkout/cancel?orderId=not-a-real-order");
  await page.getByRole("link", { name: "Back to menu" }).click();
  await expect(headerCart(page)).toHaveAccessibleName(/Cart\s*1/);

  // Where the card processor sends the guest once they have paid.
  await page.goto("/grace-fellowship/checkout/success?orderId=not-a-real-order");
  await expect(page).toHaveURL(/\/grace-fellowship\/order\/not-a-real-order/);

  await page.goto(MENU);
  await expect(card(page, "Horchata")).toBeVisible();
  await expect(headerCart(page)).toHaveAccessibleName("Cart");
});

test("order history does not send a guest to the staff sign-in", async ({ page }) => {
  await page.goto("/grace-fellowship/orders");
  await expect(page.getByRole("heading", { name: "Your Orders" })).toBeVisible();
  await expect(page.getByRole("link", { name: /sign in/i })).toHaveCount(0);
  await page.getByRole("main").getByRole("link", { name: "Browse the menu" }).click();
  await expect(card(page, "Horchata")).toBeVisible();
});
