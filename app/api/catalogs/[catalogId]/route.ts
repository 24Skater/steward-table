import { auth } from "@/lib/auth";
import { db } from "@/lib/db";
import { membershipFor } from "@/lib/platform/church-access";
import { can } from "@/lib/rbac/can";
import { BAD_TIME, instantOf, isTimeValue } from "@/lib/time/church-time";
import { churchZone } from "@/lib/time/church-zone";
import type { Prisma } from "@prisma/client";
import { type NextRequest, NextResponse } from "next/server";

async function getAuthSession() {
  const session = await auth();
  if (!session?.user?.id) return null;
  return session;
}

export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ catalogId: string }> },
) {
  const session = await getAuthSession();
  if (!session) {
    return NextResponse.json({ error: "Unauthenticated" }, { status: 401 });
  }

  const { catalogId } = await params;
  const body = (await req.json().catch(() => null)) as {
    name?: string;
    description?: string | null;
    translations?: Record<string, unknown> | null;
    opensAt?: string | null;
    closesAt?: string | null;
  } | null;

  const catalog = await db.catalog.findUnique({
    where: { id: catalogId },
    select: { churchId: true },
    ...({ _bypassTenancyCheck: true } as object),
  });

  if (!catalog) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }

  const membership = await membershipFor(session.user.memberships, catalog.churchId, req.method);
  if (membership instanceof Response) return membership;
  if (!membership) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  const result = await can("catalog.edit", {
    userId: session.user.id,
    churchId: catalog.churchId,
    roles: membership.roles,
  });
  if (!result.allowed) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  // The sale's times are the church's own clock, unless they say their offset.
  const times = [body?.opensAt, body?.closesAt].filter(Boolean) as string[];
  if (!times.every(isTimeValue)) {
    return NextResponse.json({ error: BAD_TIME }, { status: 400 });
  }
  const zone = await churchZone(catalog.churchId);

  const updated = await db.catalog.update({
    where: { id: catalogId, churchId: catalog.churchId },
    data: {
      ...(body?.name !== undefined && { name: body.name }),
      ...(body?.description !== undefined && { description: body.description }),
      ...(body?.translations !== undefined && {
        translations: body.translations as Prisma.InputJsonValue,
      }),
      ...(body?.opensAt !== undefined && {
        opensAt: body.opensAt ? instantOf(body.opensAt, zone) : null,
      }),
      ...(body?.closesAt !== undefined && {
        closesAt: body.closesAt ? instantOf(body.closesAt, zone) : null,
      }),
    },
  });

  return NextResponse.json(updated);
}

export async function DELETE(
  req: NextRequest,
  { params }: { params: Promise<{ catalogId: string }> },
) {
  const session = await getAuthSession();
  if (!session) {
    return NextResponse.json({ error: "Unauthenticated" }, { status: 401 });
  }

  const { catalogId } = await params;

  const catalog = await db.catalog.findUnique({
    where: { id: catalogId },
    select: { churchId: true },
    ...({ _bypassTenancyCheck: true } as object),
  });

  if (!catalog) {
    return NextResponse.json({ error: "Not found" }, { status: 404 });
  }

  const membership = await membershipFor(session.user.memberships, catalog.churchId, req.method);
  if (membership instanceof Response) return membership;
  if (!membership) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  const result = await can("catalog.edit", {
    userId: session.user.id,
    churchId: catalog.churchId,
    roles: membership.roles,
  });
  if (!result.allowed) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  await db.catalog.update({
    where: { id: catalogId, churchId: catalog.churchId },
    data: { deletedAt: new Date() },
  });

  return new NextResponse(null, { status: 204 });
}
