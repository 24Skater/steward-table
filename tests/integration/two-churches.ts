import { PrismaClient } from "@prisma/client";
import { NextRequest } from "next/server";

export const raw = new PrismaClient();
const tag = `t${Date.now()}${Math.floor(Math.random() * 1000)}`;
let count = 0;
const churchIds: string[] = [];
const userIds: string[] = [];

/** A church with one open catalog holding a $10 item that has a $2 extra. */
export async function makeChurch(id?: string) {
  const slug = `${tag}-${++count}`;
  const church = await raw.church.create({
    data: {
      id,
      slug,
      name: `Church ${count}`,
      settings: { create: { brandTokens: { deliveryEnabled: true, dineInEnabled: true } } },
    },
  });
  churchIds.push(church.id);
  const churchId = church.id;
  const catalog = await raw.catalog.create({
    data: { churchId, name: "Sunday", slug: "sunday", status: "OPEN" },
  });
  const item = await raw.item.create({
    data: {
      churchId,
      name: "Plate",
      defaultPrice: 1000,
      translations: { es: { name: "Plato" } },
      catalogItems: { create: { catalogId: catalog.id } },
      modifierGroups: {
        create: {
          group: {
            create: {
              churchId,
              name: "Sides",
              options: { create: { name: "Extra", priceDelta: 200 } },
            },
          },
        },
      },
    },
  });
  const zone = await raw.deliveryZone.create({
    data: { churchId, name: "Town", postalCodes: ["00000"], feeCents: 300, minOrderCents: 0 },
  });
  return { churchId, slug, catalogId: catalog.id, itemId: item.id, zoneId: zone.id };
}

export type Church = Awaited<ReturnType<typeof makeChurch>>;

export async function makeUser(name: string) {
  const email = `${name}-${tag}-${++count}@example.org`;
  const user = await raw.user.create({ data: { email, name } });
  userIds.push(user.id);
  return user;
}

/** The session the app would build for this person. */
export async function sessionFor(userId: string) {
  const user = await raw.user.findUniqueOrThrow({ where: { id: userId } });
  const memberships = await raw.membership.findMany({
    where: { userId, status: "ACTIVE" },
    orderBy: { createdAt: "asc" },
  });
  return { user: { id: userId, email: user.email, memberships } };
}

export function post(path: string, body?: unknown, headers: Record<string, string> = {}) {
  return new NextRequest(`http://localhost:3000${path}`, {
    method: "POST",
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

export const params = <T>(value: T) => ({ params: Promise.resolve(value) });

export async function cleanUp() {
  const where = { churchId: { in: churchIds } };
  const order = { order: where };
  await raw.payment.deleteMany({ where: order });
  await raw.orderEvent.deleteMany({ where: order });
  await raw.orderItem.deleteMany({ where: order });
  await raw.deliveryInfo.deleteMany({ where: order });
  await raw.order.deleteMany({ where });
  await raw.customer.deleteMany({ where });
  await raw.invitation.deleteMany({ where });
  await raw.catalogItem.deleteMany({ where: { catalog: where } });
  await raw.itemModifierGroup.deleteMany({ where: { item: where } });
  await raw.modifierOption.deleteMany({ where: { group: where } });
  await raw.church.deleteMany({ where: { id: { in: churchIds } } });
  await raw.user.deleteMany({ where: { id: { in: userIds } } });
  await raw.$disconnect();
}
