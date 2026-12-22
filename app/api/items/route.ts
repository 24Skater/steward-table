import { auth } from "@/lib/auth";
import { db } from "@/lib/db";
import { membershipFor } from "@/lib/platform/church-access";
import { can } from "@/lib/rbac/can";
import type { Prisma } from "@prisma/client";
import { type NextRequest, NextResponse } from "next/server";

export async function POST(req: NextRequest) {
  const session = await auth();
  if (!session?.user?.id) {
    return NextResponse.json({ error: "Unauthenticated" }, { status: 401 });
  }

  const body = (await req.json().catch(() => null)) as Record<string, unknown> | null;

  if (
    !body ||
    typeof body.name !== "string" ||
    !body.name.trim() ||
    typeof body.churchId !== "string" ||
    !body.churchId ||
    typeof body.basePrice !== "number"
  ) {
    return NextResponse.json({ error: "Missing required fields" }, { status: 400 });
  }

  const membership = await membershipFor(session.user.memberships, body.churchId, req.method);
  if (membership instanceof Response) return membership;
  if (!membership) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  const result = await can("catalog.edit", {
    userId: session.user.id,
    churchId: membership.churchId,
    roles: membership.roles,
  });
  if (!result.allowed) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  const item = await db.item.create({
    data: {
      name: body.name.trim(),
      description:
        typeof body.description === "string" && body.description.trim()
          ? body.description.trim()
          : null,
      defaultPrice: Math.round((body.basePrice as number) * 100),
      status: body.isAvailable === false ? "INACTIVE" : "ACTIVE",
      churchId: body.churchId as string,
      imageUrl:
        typeof body.imageUrl === "string" && body.imageUrl.trim() ? body.imageUrl.trim() : null,
      ...(body.translations != null && {
        translations: body.translations as Prisma.InputJsonValue,
      }),
    },
  });

  return NextResponse.json(item, { status: 201 });
}
