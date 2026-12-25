import { type Page, expect, test } from "@playwright/test";

// Needs the demo churches: `pnpm db:seed:multi`.

const PAGES = [
  "/",
  "/orders",
  "/customers",
  "/inventory",
  "/drivers",
  "/reports",
  "/team",
  "/menu",
  "/catalog",
  "/modifier-groups",
  "/kitchens",
  "/deliveries",
  "/profile",
  "/settings",
  "/settings/church",
  "/settings/delivery",
  "/settings/notifications",
  "/settings/payment",
  "/settings/receipt",
  "/settings/staff",
  "/settings/tips",
  "/settings/webhooks",
  "/settings/audit",
];

/** Elements that stick out past the screen, outside anything that scrolls sideways itself. */
const sticking = (page: Page) =>
  page.evaluate(() => {
    const clipped = (el: Element): boolean => {
      for (let up = el.parentElement; up && up !== document.body; up = up.parentElement) {
        const { overflowX } = getComputedStyle(up);
        if (overflowX !== "visible" && up.getBoundingClientRect().right <= innerWidth) return true;
      }
      return false;
    };
    const main = document.querySelector("main");
    return {
      page: Math.max(
        document.documentElement.scrollWidth,
        main ? main.scrollWidth + main.getBoundingClientRect().left : 0,
      ),
      elements: [...document.querySelectorAll("body *")]
        .filter((el) => el.getBoundingClientRect().right > innerWidth + 1 && !clipped(el))
        .slice(0, 4)
        .map((el) => `${el.tagName} ${el.getAttribute("class") ?? ""}`.slice(0, 120)),
    };
  });

async function fits(page: Page, where: string, width: number) {
  await page.waitForLoadState("networkidle").catch(() => {});
  const found = await sticking(page);
  expect.soft(found.elements, where).toEqual([]);
  expect.soft(found.page, where).toBeLessThanOrEqual(width);
}

async function signIn(page: Page) {
  await page.goto("/auth/sign-in");
  await page.getByLabel("Email").first().fill("owner@gracefellowship.demo");
  await page.getByLabel("Password").fill("demo1234");
  await page.getByRole("button", { name: /^sign in$/i }).click();
  await page.waitForURL((url) => !url.pathname.includes("/auth/sign-in"));
}

test("staff screens fit 320px and the menu works by keyboard", async ({ page }) => {
  test.slow();
  await page.setViewportSize({ width: 320, height: 720 });
  await signIn(page);
  for (const path of PAGES) {
    await page.goto(path);
    await fits(page, path, 320);
  }

  await page.goto("/catalog");
  await page.locator('main a[href^="/catalog/"]').first().click();
  await expect(page.getByRole("link", { name: "Back to catalogs" })).toBeVisible();
  await fits(page, "one catalog", 320);

  await page.goto("/");
  const open = page.getByRole("button", { name: "Open menu" });
  await open.press("Enter");
  const menu = page.getByRole("dialog");
  await expect(menu.getByRole("link", { name: "Orders" })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(menu).toBeHidden();
  await expect(open).toBeFocused();
  await open.press("Enter");
  await menu.getByRole("link", { name: "Customers" }).press("Enter");
  await expect(page).toHaveURL(/\/customers$/);
  await expect(menu).toBeHidden();

  // Search from the menu: the menu gives way to the search box.
  await open.press("Enter");
  await menu.getByRole("button", { name: /command palette/i }).press("Enter");
  await expect(page.getByRole("combobox")).toBeFocused();
});

test("the menu closes on its own page, and its parts fit it", async ({ page }) => {
  test.slow();
  await page.setViewportSize({ width: 320, height: 720 });
  await signIn(page);
  await page.goto("/orders");
  const open = page.getByRole("button", { name: "Open menu" });
  await open.click();
  const menu = page.getByRole("dialog");

  const close = await menu.getByRole("button", { name: "Close" }).boundingBox();
  expect(close?.width).toBeGreaterThanOrEqual(44);
  expect(close?.height).toBeGreaterThanOrEqual(44);

  await menu.getByRole("button", { name: "Notifications" }).click();
  const panel = await menu
    .getByText("Notifications", { exact: true })
    .locator("xpath=ancestor::div[contains(@class,'absolute')][1]")
    .boundingBox();
  const sheet = await menu.boundingBox();
  expect((panel?.x ?? 0) + (panel?.width ?? 999)).toBeLessThanOrEqual(sheet?.width ?? 0);

  await menu.getByRole("link", { name: "Orders" }).click();
  await expect(menu).toBeHidden();
});

test("the sidebar stays put at 1280px", async ({ page }) => {
  test.slow();
  await page.setViewportSize({ width: 1280, height: 800 });
  await signIn(page);
  const nav = page.getByRole("navigation", { name: "Dashboard navigation" });
  await expect(nav).toBeVisible();
  await expect(page.getByRole("button", { name: "Open menu" })).toBeHidden();
  for (const path of PAGES) {
    await page.goto(path);
    await fits(page, path, 1280);
  }
});

for (const width of [320, 1280]) {
  test(`checkout and the order page fit ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 800 });
    await page.goto("/grace-fellowship");
    await page
      .getByRole("main")
      .getByRole("button", { name: /Horchata/ })
      .click();
    await page.locator("header").getByRole("button", { name: /cart/i }).click();
    await page.getByRole("button", { name: "Proceed to checkout" }).click();
    await page.getByLabel("Name").fill("A Guest With A Rather Long Name");
    await fits(page, "checkout", width);
    await page.getByRole("button", { name: "Cash on pickup" }).press("Enter");
    await page.getByRole("button", { name: /Place order/ }).press("Enter");
    await expect(page).toHaveURL(/\/order\/.+/, { timeout: 30_000 });
    await fits(page, "order page", width);
    // A progress step's name stays on one line, not broken mid-word.
    const label = await page.getByText("Awaiting Pickup", { exact: true }).boundingBox();
    if (width === 320) expect(label?.height).toBeLessThan(24);

    // The same order as staff print it.
    const id = new URL(page.url()).pathname.split("/").pop();
    await page.addInitScript(() => {
      window.print = () => {};
    });
    await signIn(page);
    await page.goto(`/orders/${id}/print`);
    await fits(page, "printed order", width);
    // Each line shows the whole of its name and its price.
    const cut = await page.locator(".item-row > span:not(.item-dots)").evaluateAll((spans) =>
      spans
        .filter((s) => {
          const row = s.parentElement as HTMLElement;
          const past = s.getBoundingClientRect().right > row.getBoundingClientRect().right + 1;
          return past || s.scrollWidth > s.clientWidth + 1;
        })
        .map((s) => s.textContent),
    );
    expect(cut).toEqual([]);
  });
}
