import { type Page, expect, test } from "@playwright/test";
import { PrismaClient, type Role } from "@prisma/client";
import bcrypt from "bcryptjs";

// Needs the demo churches (`pnpm db:seed:multi`) and DATABASE_URL: the seed has an
// owner only, so the other roles are added here.

const PASSWORD = "demo1234";
const HOMES = { COOK: "/kitchen", DRIVER: "/d", VIEWER: "/reports" } as const;
const email = (role: Role) => `${role.toLowerCase()}@gracefellowship.demo`;

test.beforeAll(async () => {
  const db = new PrismaClient();
  const church = await db.church.findFirstOrThrow({ where: { slug: "grace-fellowship" } });
  const passwordHash = await bcrypt.hash(PASSWORD, 10);
  for (const role of Object.keys(HOMES) as Role[]) {
    const user = await db.user.upsert({
      where: { email: email(role) },
      update: { passwordHash },
      create: { email: email(role), name: role, passwordHash },
    });
    await db.membership.upsert({
      where: { userId_churchId: { userId: user.id, churchId: church.id } },
      update: { roles: [role], status: "ACTIVE" },
      create: { userId: user.id, churchId: church.id, roles: [role], status: "ACTIVE" },
    });
  }
  await db.$disconnect();
});

async function signIn(page: Page, role: Role) {
  await page.goto("/auth/sign-in");
  await page.getByLabel("Email").first().fill(email(role));
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: /^sign in$/i }).click();
}

for (const [role, home] of Object.entries(HOMES)) {
  test(`a ${role.toLowerCase()} signs in and is never sent round in circles`, async ({ page }) => {
    test.slow();
    await signIn(page, role as Role);
    const atHome = new RegExp(`${home}$`);
    await expect(page).toHaveURL(atHome);
    // Pages this role may not see lead home too.
    for (const path of ["/", "/orders", "/customers", "/settings"]) {
      await page.goto(path);
      await expect(page).toHaveURL(atHome);
    }
  });
}

// What each role is offered, in the sidebar and in the search box.
const OFFERED: Record<string, string[]> = {
  COOK: ["Kitchen"],
  DRIVER: ["My deliveries", "Drivers"],
  VIEWER: [],
};
const GUARDED = [
  "Orders",
  "Kitchen",
  "Menu Items",
  "Modifiers",
  "Customers",
  "Drivers",
  "Team",
  "Settings",
  "My deliveries",
];

for (const [role, offered] of Object.entries(OFFERED)) {
  test(`a ${role.toLowerCase()} is offered only the pages they can use`, async ({ page }) => {
    test.slow();
    await signIn(page, role as Role);
    await expect(page).not.toHaveURL(/sign-in/);
    await page.goto("/profile");
    const nav = page.getByRole("complementary");
    for (const name of GUARDED) {
      await expect(nav.getByRole("link", { name, exact: true })).toHaveCount(
        offered.includes(name) ? 1 : 0,
      );
    }
    await page.keyboard.press("Control+k");
    await expect(page.getByRole("option", { name: "My Profile" })).toBeVisible();
    const hidden = ["Orders", "Customers", "Deliveries", "Team", "Church Settings", "Audit Log"];
    for (const name of hidden) {
      await expect(page.getByRole("option", { name, exact: true })).toHaveCount(0);
    }
  });
}

test("an owner is offered everything", async ({ page }) => {
  test.slow();
  await page.goto("/auth/sign-in");
  await page.getByLabel("Email").first().fill("owner@gracefellowship.demo");
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: /^sign in$/i }).click();
  await expect(page).not.toHaveURL(/sign-in/);
  await page.goto("/profile");
  const nav = page.getByRole("complementary");
  for (const name of GUARDED.filter((n) => n !== "My deliveries")) {
    await expect(nav.getByRole("link", { name, exact: true })).toHaveCount(1);
  }
  await page.keyboard.press("Control+k");
  await expect(page.getByRole("option", { name: "Church Settings" })).toBeVisible();
});

test("a cook can sign out from a kitchen screen", async ({ page }) => {
  test.slow();
  await signIn(page, "COOK");
  await expect(page).toHaveURL(/\/kitchen$/);
  await page.locator('main a[href^="/kitchen/"]').first().click();
  await expect(page.getByRole("link", { name: "Profile" })).toBeVisible();
  // The board keeps to the screen under the new bar.
  const overflow = await page.evaluate(
    () => document.documentElement.scrollHeight - window.innerHeight,
  );
  expect(overflow).toBeLessThanOrEqual(0);
  await page.getByRole("link", { name: "Sign out" }).click();
  // Auth.js asks once more before it ends the session.
  await page.getByRole("button", { name: "Sign out" }).click();
  await expect(page).toHaveURL(/sign-in/);
  await page.goto("/kitchen");
  await expect(page).toHaveURL(/sign-in/);
});
