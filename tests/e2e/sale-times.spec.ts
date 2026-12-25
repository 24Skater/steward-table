import { type Page, expect, test } from "@playwright/test";

// Needs the demo churches (`pnpm db:seed:multi`). The church keeps New York time.
test.use({ timezoneId: "Asia/Tokyo" });

const closes = (page: Page) => page.getByLabel("Closes at (optional)");

async function edit(page: Page) {
  await page.goto("/catalog");
  await page.getByRole("button", { name: "Edit" }).first().click();
  await expect(closes(page)).toBeVisible();
}

/** What the dialog sends. */
async function save(page: Page) {
  const sent = page.waitForRequest((request) => request.method() === "PATCH");
  await page.getByRole("button", { name: "Save changes" }).click();
  const body = (await sent).postDataJSON() as Record<string, unknown>;
  await expect(page.getByRole("dialog")).toBeHidden();
  return body;
}

test("sale times are typed on the church's clock, and sent only when changed", async ({ page }) => {
  test.slow();
  await page.goto("/auth/sign-in");
  await page.getByLabel("Email").first().fill("owner@gracefellowship.demo");
  await page.getByLabel("Password").fill("demo1234");
  await page.getByRole("button", { name: /^sign in$/i }).click();
  await expect(page).not.toHaveURL(/sign-in/);

  await edit(page);
  await closes(page).fill("2030-06-01T18:00");
  const changed = await save(page);
  expect(changed.closesAt).toBe("2030-06-01T18:00");
  expect(changed).not.toHaveProperty("opensAt");

  await edit(page);
  await expect(closes(page)).toHaveValue("2030-06-01T18:00");
  const untouched = await save(page);
  expect(untouched).not.toHaveProperty("closesAt");
  expect(untouched).not.toHaveProperty("opensAt");

  // Leave the menu as the other tests expect it.
  await edit(page);
  await closes(page).fill("");
  expect((await save(page)).closesAt).toBeNull();
});
