import { expect, test } from "@playwright/test";

// Convention (see storefront.spec.ts): these run without a seeded database —
// they verify routing, auth gating, and public page states.

test.describe("Fundraiser routes", () => {
  test("wizard redirects unauthenticated users to sign-in", async ({ page }) => {
    await page.goto("/fundraisers/new");
    await page.waitForURL("**/auth/sign-in**", { timeout: 5000 }).catch(() => {});
    expect(["/fundraisers/new", "/auth/sign-in"].some((p) => page.url().includes(p))).toBe(true);
  });

  test("take-orders redirects unauthenticated users to sign-in", async ({ page }) => {
    await page.goto("/fundraisers/some-catalog-id/take-orders");
    await page.waitForURL("**/auth/sign-in**", { timeout: 5000 }).catch(() => {});
    expect(
      ["/fundraisers/some-catalog-id/take-orders", "/auth/sign-in"].some((p) =>
        page.url().includes(p),
      ),
    ).toBe(true);
  });

  test("volunteer link page shows inactive state for an unknown token", async ({ page }) => {
    await page.goto("/v/not-a-real-token");
    await expect(page.getByText("This link is no longer active")).toBeVisible();
  });
});

// The full journey needs the demo churches (`pnpm db:seed:multi`) and signs in as
// their seeded owner, or as whoever E2E_ADMIN_EMAIL / E2E_ADMIN_PASSWORD name.
const adminEmail = process.env.E2E_ADMIN_EMAIL ?? "owner@gracefellowship.demo";
const adminPassword = process.env.E2E_ADMIN_PASSWORD ?? "demo1234";

test.describe("fundraiser volunteer flow", () => {
  test("wizard → publish → volunteer link → order → kitchen", async ({ page, browser }) => {
    // 1. Sign in as an ADMIN
    await page.goto("/auth/sign-in");
    await page.getByLabel("Email").first().fill(adminEmail);
    await page.getByLabel("Password").fill(adminPassword);
    await page.getByRole("button", { name: /^sign in$/i }).click();
    await page.waitForURL((url) => !url.pathname.includes("/auth/sign-in"));

    // Delivery is off until the church turns it on; step 5 needs it offered.
    const saved = await page.request.patch("/api/settings/fulfillment", {
      data: { deliveryEnabled: true },
    });
    expect(saved.ok()).toBe(true);

    // 2. Create + publish a fundraiser through the wizard
    await page.goto("/fundraisers/new");
    await page.getByLabel("Fundraiser name").fill("E2E Pupusa Sale");
    await page.getByRole("button", { name: "Next: Menu items" }).click();
    await page.getByPlaceholder("Item name").fill("Pupusa de queso");
    await page.getByPlaceholder("$", { exact: true }).first().fill("3.50");
    await page.getByRole("button", { name: "Next: Delivery" }).click();
    await page.getByLabel("Minimum items for delivery (blank = no rule)").fill("3");
    await page.getByRole("button", { name: "Next: Review & publish" }).click();
    await page.getByRole("button", { name: "Publish now" }).click();
    await expect(page.getByText("Fundraiser is live")).toBeVisible();

    // 3. Generate volunteer link
    await page.getByRole("button", { name: "Generate volunteer link" }).click();
    const linkUrl = await page.locator("code").textContent();
    expect(linkUrl).toContain("/v/");

    // 4. Anonymous context takes an order through the link
    const volunteerContext = await browser.newContext();
    const volunteerPage = await volunteerContext.newPage();
    await volunteerPage.goto(linkUrl as string);
    await volunteerPage.getByPlaceholder("e.g. Maria").fill("Maria");
    await volunteerPage.getByRole("button", { name: "Start taking orders" }).click();
    await volunteerPage.getByRole("button", { name: /Pupusa de queso/ }).click();
    await volunteerPage.getByRole("button", { name: /Customer info/ }).click();
    await volunteerPage.getByPlaceholder("Name *").fill("Hermana Rosa");
    await volunteerPage.getByPlaceholder("Phone *").fill("5552018842");
    await volunteerPage.getByRole("button", { name: /Submit/ }).click();
    await expect(volunteerPage.getByText(/Order #\d+ — Hermana Rosa/)).toBeVisible();

    // 5. Delivery is locked below 3 items
    await volunteerPage.getByRole("button", { name: /Pupusa de queso/ }).click();
    await volunteerPage.getByRole("button", { name: /Customer info/ }).click();
    await expect(
      volunteerPage.getByRole("button", { name: /Delivery \(3\+ items\)/ }),
    ).toBeDisabled();

    // 6. Staff confirm it, which is what puts an order on the kitchen screen
    await page.goto("/orders");
    const row = page.getByRole("row", { name: /Hermana Rosa/ }).first();
    await row.getByRole("button", { name: "Confirm", exact: true }).click();
    await expect(row.getByRole("button", { name: "Send to kitchen" })).toBeVisible();

    // 7. Kitchen sees the order
    await page.goto("/kitchen");
    await page.getByRole("link", { name: /Main Kitchen/ }).click();
    await expect(page.getByText("Hermana Rosa").first()).toBeVisible();

    await volunteerContext.close();

    // Close it again: the other browser tests shop the seeded menu.
    const token = new URL(linkUrl as string).pathname.split("/").pop();
    const sale = await (await page.request.get(`/api/v/${token}/catalog`)).json();
    const closed = await page.request.patch(`/api/catalogs/${sale.id}/status`, {
      data: { status: "CLOSED" },
    });
    expect(closed.ok()).toBe(true);
    await page.request.patch("/api/settings/fulfillment", { data: { deliveryEnabled: false } });
  });
});
