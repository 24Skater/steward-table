import { expect, test } from "@playwright/test";

// Needs the demo churches (`pnpm db:seed:multi`).
test("a stocktake saves only the counts that were changed", async ({ page }) => {
  test.slow();
  await page.goto("/auth/sign-in");
  await page.getByLabel("Email").first().fill("owner@gracefellowship.demo");
  await page.getByLabel("Password").fill("demo1234");
  await page.getByRole("button", { name: /^sign in$/i }).click();
  await expect(page).not.toHaveURL(/sign-in/);

  await page.goto("/inventory");
  for (const name of ["Counted cups", "Uncounted plates"]) {
    await page.getByRole("button", { name: "Add Item" }).click();
    await page.getByLabel("Item Name").fill(name);
    await page
      .getByRole("dialog")
      .getByRole("button", { name: /add|create|save/i })
      .click();
    await expect(page.getByRole("dialog")).toBeHidden();
  }

  const saved: unknown[] = [];
  page.on("request", (request) => {
    if (request.method() === "PATCH") saved.push(request.postDataJSON());
  });
  await page.getByRole("button", { name: "Stocktake" }).click();
  await page.getByRole("spinbutton", { name: "Count of Counted cups" }).first().fill("7");
  await page.getByRole("button", { name: "Save counts" }).click();
  await expect(page.getByRole("button", { name: "Stocktake" })).toBeVisible();
  expect(saved).toEqual([{ quantityOnHand: 7 }]);
});
