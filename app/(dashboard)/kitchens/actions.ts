"use server";

import { requireAuth } from "@/lib/auth/helpers";
import { db } from "@/lib/db";
import { generateUniqueKitchenSlug } from "@/lib/kitchens/slug";
import { checkEntitlement } from "@/lib/platform/entitlements";
import { can } from "@/lib/rbac/can";
import { revalidatePath } from "next/cache";

async function requireCatalogEdit() {
  const session = await requireAuth();
  const membership = session.user.memberships?.find((m) => m.status === "ACTIVE");
  if (!membership) throw new Error("No active membership");
  const result = await can("catalog.edit", {
    userId: session.user.id,
    churchId: membership.churchId,
    roles: membership.roles,
  });
  if (!result.allowed) throw new Error(result.reason ?? "Forbidden");
  // An action can be posted to any address, so the middleware cannot be the only check.
  const entitlement = await checkEntitlement(membership.churchId, true);
  if (!entitlement.allow) {
    throw new Error("Your church's account is read-only or has no access to Table.");
  }
  return membership.churchId;
}

export async function createKitchen(name: string): Promise<void> {
  const churchId = await requireCatalogEdit();
  const trimmed = name.trim();
  if (!trimmed) throw new Error("Kitchen name is required");
  if (trimmed.length > 100) throw new Error("Kitchen name must be 100 characters or fewer");

  const existing = await db.kitchen.findMany({
    where: { churchId },
    select: { slug: true },
  });
  const slug = generateUniqueKitchenSlug(
    trimmed,
    existing.map((k) => k.slug),
  );

  try {
    await db.kitchen.create({ data: { churchId, name: trimmed, slug } });
  } catch (e: unknown) {
    if (e instanceof Error && e.message.includes("P2002")) {
      throw new Error("A kitchen with that name already exists");
    }
    throw e;
  }
  revalidatePath("/kitchens");
}

export async function renameKitchen(kitchenId: string, name: string): Promise<void> {
  const churchId = await requireCatalogEdit();
  const trimmed = name.trim();
  if (!trimmed) throw new Error("Kitchen name is required");
  if (trimmed.length > 100) throw new Error("Kitchen name must be 100 characters or fewer");

  await db.kitchen.updateMany({
    where: { id: kitchenId, churchId },
    data: { name: trimmed },
  });
  revalidatePath("/kitchens");
}

export async function setDefaultKitchen(kitchenId: string): Promise<void> {
  const churchId = await requireCatalogEdit();
  await db.$transaction(async (tx) => {
    await (tx.kitchen.updateMany as PrismaBypass)({
      where: { churchId, isDefault: true },
      data: { isDefault: false },
    });
    await (tx.kitchen.updateMany as PrismaBypass)({
      where: { id: kitchenId, churchId },
      data: { isDefault: true },
    });
  });
  revalidatePath("/kitchens");
}

export async function archiveKitchen(kitchenId: string): Promise<void> {
  const churchId = await requireCatalogEdit();

  await db.$transaction(async (tx) => {
    const kitchen = await (tx.kitchen.findFirst as PrismaBypass)({
      where: { id: kitchenId, churchId },
      select: { id: true, isDefault: true },
    });
    if (!kitchen) throw new Error("Kitchen not found");
    if (kitchen.isDefault) throw new Error("The default kitchen cannot be archived");

    const defaultKitchen = await (tx.kitchen.findFirst as PrismaBypass)({
      where: { churchId, isDefault: true },
      select: { id: true },
    });
    if (!defaultKitchen) throw new Error("No default kitchen to reassign catalogs to");

    await (tx.catalog.updateMany as PrismaBypass)({
      where: { churchId, kitchenId: kitchen.id },
      data: { kitchenId: defaultKitchen.id },
    });
    await (tx.kitchen.updateMany as PrismaBypass)({
      where: { id: kitchen.id, churchId },
      data: { deletedAt: new Date() },
    });
  });
  revalidatePath("/kitchens");
}

export async function setKitchenCatalogs(kitchenId: string, catalogIds: string[]): Promise<void> {
  const churchId = await requireCatalogEdit();

  const kitchen = await db.kitchen.findFirst({
    where: { id: kitchenId, churchId },
    select: { id: true },
  });
  if (!kitchen) throw new Error("Kitchen not found");

  await db.$transaction(async (tx) => {
    // Detach catalogs currently on this kitchen that are no longer selected.
    await (tx.catalog.updateMany as PrismaBypass)({
      where: { churchId, kitchenId: kitchen.id, id: { notIn: catalogIds } },
      data: { kitchenId: null },
    });
    // Attach the selected catalogs to this kitchen.
    if (catalogIds.length > 0) {
      await (tx.catalog.updateMany as PrismaBypass)({
        where: { churchId, id: { in: catalogIds } },
        data: { kitchenId: kitchen.id },
      });
    }
  });
  revalidatePath("/kitchens");
  revalidatePath(`/kitchens/${kitchenId}`);
}
