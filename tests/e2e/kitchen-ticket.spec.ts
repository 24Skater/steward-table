import { expect, test } from "@playwright/test";
import { PrismaClient } from "@prisma/client";
import bcrypt from "bcryptjs";

// Needs the demo churches (`pnpm db:seed:multi`) and DATABASE_URL.

const email = "ticket-cook@gracefellowship.demo";
const PASSWORD = "demo1234";
// Anybody can type a name, so it must reach paper as text.
const typed = `Sam <b>Typed</b> ${Date.now()}`;

test.beforeAll(async () => {
  const db = new PrismaClient();
  const { id: churchId } = await db.church.findFirstOrThrow({
    where: { slug: "grace-fellowship" },
  });
  const passwordHash = await bcrypt.hash(PASSWORD, 10);
  const user = await db.user.upsert({
    where: { email },
    update: { passwordHash },
    create: { email, name: "Cook", passwordHash },
  });
  await db.membership.upsert({
    where: { userId_churchId: { userId: user.id, churchId } },
    update: { roles: ["COOK"], status: "ACTIVE" },
    create: { userId: user.id, churchId, roles: ["COOK"], status: "ACTIVE" },
  });
  const catalog = await db.catalog.findFirstOrThrow({ where: { churchId, status: "OPEN" } });
  const customer = await db.customer.create({ data: { churchId, name: "Pat Stored" } });
  const { value } = await db.orderCounter.upsert({
    where: { churchId },
    create: { churchId, value: 1 },
    update: { value: { increment: 1 } },
  });
  await db.order.create({
    data: {
      churchId,
      catalogId: catalog.id,
      customerId: customer.id,
      number: value,
      channel: "ONLINE",
      fulfillment: "PICKUP",
      status: "CONFIRMED",
      currency: "USD",
      receiptLanguageVersion: 1,
      subtotal: 0,
      total: 0,
      payments: {
        create: {
          method: "CASH",
          amount: 0,
          currency: "USD",
          metadata: { contactName: typed },
        },
      },
    },
  });
  await db.$disconnect();
});

test("the printed kitchen ticket names the person who ordered", async ({ page }) => {
  test.slow();
  await page.goto("/auth/sign-in");
  await page.getByLabel("Email").first().fill(email);
  await page.getByLabel("Password").fill(PASSWORD);
  await page.getByRole("button", { name: /^sign in$/i }).click();
  await expect(page).toHaveURL(/\/kitchen/);
  await page.goto("/kitchen/main");

  const card = page.getByRole("article").filter({ hasText: typed });
  const [ticket] = await Promise.all([
    page.waitForEvent("popup"),
    card.getByRole("button", { name: /print/i }).click(),
  ]);
  await expect(ticket.getByText(`For: ${typed}`)).toBeVisible();
  await expect(page.getByText("Pat Stored")).toHaveCount(0);
});
