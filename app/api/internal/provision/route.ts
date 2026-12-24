/**
 * POST /api/internal/provision
 *
 * Called by the Steward console when an organization signs up for Table. It
 * creates this app's tenant root, with the settings and default kitchen every
 * church needs — the console owns identity, billing and entitlements, and this
 * app owns its own schema.
 *
 * Two properties the console depends on:
 *
 * 1. **`Church.id` is the console's `orgId`.** Not a mapping table, not a
 *    foreign key — the same value. One organization has one id across all four
 *    Steward apps, forever, and it is minted by the console.
 * 2. **Idempotent by `orgId`.** The console retries with backoff, so a second
 *    call for an org that already exists must succeed and change nothing. That
 *    is what makes retrying safe rather than merely tolerable.
 *
 * There is deliberately no DNS or certificate work here. The wildcard record
 * and wildcard certificate already resolve the tenant host for this product.
 */

import { db } from "@/lib/db";
import { createDefaultKitchen } from "@/lib/kitchens/defaults";
import { isPlatformRequest } from "@/lib/platform/service-token";
import { checkSlugFormat } from "@/lib/platform/slug";
import { type NextRequest, NextResponse } from "next/server";
import { z } from "zod";

export const dynamic = "force-dynamic";

const provisionSchema = z.object({
  orgId: z.string().uuid(),
  slug: z.string().min(2).max(31),
  organizationName: z.string().min(1).max(200),
  ownerEmail: z.string().email().optional(),
});

/** Orders only reach a kitchen screen through a kitchen, and some churches have none. */
async function ensureKitchen(churchId: string): Promise<void> {
  // Archived kitchens count: a retry must not undo what somebody removed.
  const where = { churchId, ...({ withDeleted: true } as object) };
  if ((await db.kitchen.count({ where })) > 0) return;
  try {
    await createDefaultKitchen(db, churchId);
  } catch (error) {
    // A call that arrived together with this one added it first.
    if (!isUniqueViolation(error)) throw error;
  }
}

function isUniqueViolation(error: unknown): boolean {
  return (error as { code?: string } | null)?.code === "P2002";
}

/**
 * The answer for a church that is already there, or null when it is not.
 *
 * Reports ready without changing anything that exists: the console may be
 * retrying after a response it never received, and a retry must not rename a
 * church somebody has since renamed themselves.
 */
async function alreadyProvisioned(orgId: string): Promise<NextResponse | null> {
  const existing = await db.church.findUnique({
    where: { id: orgId, ...({ withDeleted: true } as object) },
    select: { id: true, deletedAt: true },
  });
  if (!existing) return null;
  // Restoring a church is a decision for a person, not for a retry.
  if (existing.deletedAt) {
    return NextResponse.json(
      {
        state: "failed",
        error: "church_deleted",
        detail: "This church was deleted in Table. Restore it in the database to use it again.",
      },
      { status: 409 },
    );
  }

  await ensureKitchen(existing.id);
  return NextResponse.json({ state: "ready", churchId: existing.id, created: false });
}

/** Church and default kitchen together, so neither exists without the other. */
async function createChurch(id: string, slug: string, name: string): Promise<void> {
  await db.$transaction(async (tx) => {
    await tx.church.create({
      // A settings row from the start, so every settings page renders real
      // defaults rather than having to cope with null on first load.
      data: { id, slug, name, settings: { create: {} } },
      select: { id: true },
    });
    await createDefaultKitchen(tx, id);
  });
}

export async function POST(req: NextRequest) {
  if (!isPlatformRequest(req.headers.get("authorization"))) {
    return NextResponse.json({ state: "failed", error: "unauthorized" }, { status: 401 });
  }

  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ state: "failed", error: "invalid_json" }, { status: 400 });
  }

  const parsed = provisionSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { state: "failed", error: "invalid_request", detail: parsed.error.issues[0]?.message },
      { status: 400 },
    );
  }

  const { orgId, organizationName } = parsed.data;
  const slug = parsed.data.slug.trim().toLowerCase();

  if (!checkSlugFormat(slug)) {
    return NextResponse.json({ state: "failed", error: "invalid_slug" }, { status: 400 });
  }

  // Church is a global model, so the tenancy guard does not require a churchId
  // here — this is the call that brings the tenant into existence.
  const done = await alreadyProvisioned(orgId);
  if (done) return done;

  // A deleted church still holds its address.
  const slugOwner = await db.church.findUnique({
    where: { slug, ...({ withDeleted: true } as object) },
    select: { id: true },
  });

  if (slugOwner) {
    // An identical call can create the church between the two reads above.
    const raced = slugOwner.id === orgId ? await alreadyProvisioned(orgId) : null;
    if (raced) return raced;

    // 409, not 500: a permanent condition the console must not retry into.
    // Its classifier fails fast on any 4xx other than 429, which surfaces the
    // collision to the operator instead of burning the retry budget.
    return NextResponse.json(
      { state: "failed", error: "slug_taken", detail: `The slug "${slug}" is already in use.` },
      { status: 409 },
    );
  }

  try {
    await createChurch(orgId, slug, organizationName);
  } catch (error) {
    const raced = isUniqueViolation(error) ? await alreadyProvisioned(orgId) : null;
    if (!raced) throw error;
    return raced;
  }

  return NextResponse.json({ state: "ready", churchId: orgId, created: true }, { status: 201 });
}
