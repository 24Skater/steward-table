import { auth } from "@/lib/auth";
import type { SessionMembership } from "@/lib/auth/types";
import { db } from "@/lib/db";
import { platformClient } from "@/lib/platform/entitlements";
import { RESERVED_ADDRESSES, RESERVED_ADDRESS_MESSAGE } from "@/lib/platform/request-gate";
import { can } from "@/lib/rbac/can";
import { zoneOrUndefined } from "@/lib/time/church-time";
import { Prisma } from "@prisma/client";
import { type NextRequest, NextResponse } from "next/server";
import { z } from "zod";

const putSchema = z.object({
  name: z.string().min(1, "Name is required").max(100),
  slug: z.string().min(1, "Slug is required"),
  timezone: z.string().refine(zoneOrUndefined, "Choose a time zone from the list"),
  legalName: z.string().max(200).nullable().optional(),
  logoUrl: z.string().url().nullable().optional(),
  accentColor: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/, "Accent color must be a valid hex color")
    .nullable()
    .optional(),
  replyToEmail: z.string().email().nullable().optional(),
  displayName: z.string().max(100).nullable().optional(),
  customerSelfCancelWindowMinutes: z.number().int().min(0).max(1440).optional(),
  smsEnabled: z.boolean().optional(),
  locale: z.enum(["EN", "ES"]).optional(),
});

// Checked only for a new address, so a church with an unusual one can still save.
const newSlugSchema = z
  .string()
  .max(63)
  .regex(/^[a-z0-9-]+$/, "Slug may only contain lowercase letters, numbers, and hyphens");

async function refuseSlugChange(churchId: string, slug: string): Promise<NextResponse | null> {
  const current = await db.church.findUnique({ where: { id: churchId }, select: { slug: true } });
  if (current?.slug === slug) return null;

  // With a console, the address is shared by every app and only the console knows who owns it.
  if (platformClient()) {
    return NextResponse.json(
      { error: "Your web address was chosen at signup and cannot be changed here." },
      { status: 409 },
    );
  }

  if (RESERVED_ADDRESSES.includes(slug)) {
    return NextResponse.json({ error: RESERVED_ADDRESS_MESSAGE }, { status: 422 });
  }

  const format = newSlugSchema.safeParse(slug);
  if (format.success) return null;
  return NextResponse.json({ error: format.error.issues[0]?.message }, { status: 422 });
}

function isSlugTaken(error: unknown): boolean {
  return (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    error.code === "P2002" &&
    String(error.meta?.target).includes("slug")
  );
}

export async function PUT(req: NextRequest) {
  const session = await auth();
  if (!session?.user?.id) {
    return NextResponse.json({ error: "Unauthenticated" }, { status: 401 });
  }

  const membership = session.user.memberships?.find(
    (m: SessionMembership) => m.status === "ACTIVE",
  );
  if (!membership) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  const canResult = await can("church.update", {
    userId: session.user.id,
    churchId: membership.churchId,
    roles: membership.roles,
  });
  if (!canResult.allowed) {
    return NextResponse.json({ error: "Forbidden" }, { status: 403 });
  }

  const rawBody = await req.json().catch(() => null);
  if (!rawBody) {
    return NextResponse.json({ error: "Invalid request body" }, { status: 400 });
  }

  const parsed = putSchema.safeParse(rawBody);
  if (!parsed.success) {
    return NextResponse.json(
      { error: parsed.error.issues[0]?.message ?? "Validation failed" },
      { status: 422 },
    );
  }

  const {
    name,
    slug,
    timezone,
    legalName,
    logoUrl,
    accentColor,
    replyToEmail,
    displayName,
    customerSelfCancelWindowMinutes,
    smsEnabled,
    locale,
  } = parsed.data;

  const refusal = await refuseSlugChange(membership.churchId, slug);
  if (refusal) return refusal;

  const writes = db.$transaction([
    db.church.update({
      where: { id: membership.churchId },
      data: {
        name,
        slug,
        timezone,
        ...(legalName !== undefined && { legalName }),
        ...(logoUrl !== undefined && { logoUrl }),
        ...(accentColor !== undefined && { accentColor }),
        ...(locale !== undefined && { locale }),
      },
      select: {
        id: true,
        name: true,
        slug: true,
        timezone: true,
        legalName: true,
        logoUrl: true,
        accentColor: true,
        locale: true,
      },
    }),
    db.churchSettings.upsert({
      where: { churchId: membership.churchId },
      create: {
        churchId: membership.churchId,
        ...(replyToEmail !== undefined && { replyToEmail }),
        ...(displayName !== undefined && { displayName }),
        ...(customerSelfCancelWindowMinutes !== undefined && {
          customerSelfCancelWindowMinutes,
        }),
        ...(smsEnabled !== undefined && { smsEnabled }),
      },
      update: {
        ...(replyToEmail !== undefined && { replyToEmail }),
        ...(displayName !== undefined && { displayName }),
        ...(customerSelfCancelWindowMinutes !== undefined && {
          customerSelfCancelWindowMinutes,
        }),
        ...(smsEnabled !== undefined && { smsEnabled }),
      },
    }),
  ]);

  try {
    const [updatedChurch] = await writes;
    return NextResponse.json({ success: true, church: updatedChurch });
  } catch (error) {
    // The unique index decides, so two requests for one address cannot both win.
    if (!isSlugTaken(error)) throw error;
    return NextResponse.json({ error: "That URL is already taken" }, { status: 409 });
  }
}
