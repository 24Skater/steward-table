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
