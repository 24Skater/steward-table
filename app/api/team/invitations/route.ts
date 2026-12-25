import { randomBytes } from "node:crypto";
import { auth } from "@/lib/auth";
import type { SessionMembership } from "@/lib/auth/types";
import { db } from "@/lib/db";
import { appBaseUrl, defaultSenderAddress } from "@/lib/platform-domain";
import { addressOfChurch } from "@/lib/platform/church-address";
import { withinLimits } from "@/lib/rate-limit";
import { can } from "@/lib/rbac/can";
import type { Role } from "@prisma/client";
import { type NextRequest, NextResponse } from "next/server";

const INVITABLE_ROLES: Role[] = ["ADMIN", "STAFF", "COOK", "DRIVER", "VIEWER"];
const INVITATION_TTL_DAYS = 7;
// Enough to set up a whole team at once, too few to mail strangers with.
const INVITES_PER_HOUR = 30;

/** False when no email went out; a failure never blocks the invitation. */
async function sendInvitation(to: string, role: Role, inviteUrl: string): Promise<boolean> {
  const resendKey = process.env.RESEND_API_KEY;
  if (!resendKey) return false;
  try {
    const { Resend } = await import("resend");
    const { error } = await new Resend(resendKey).emails.send({
      from: process.env.RESEND_FROM_EMAIL ?? defaultSenderAddress("noreply"),
      to,
      subject: "You have been invited to join Steward · Table",
      html: `
          <p>You have been invited to join a church on Steward · Table.</p>
          <p>Your role will be: <strong>${role}</strong></p>
          <p><a href="${inviteUrl}">Accept invitation</a></p>
          <p>Sign in with this email address to accept. The invitation expires in ${INVITATION_TTL_DAYS} days.</p>
        `,
    });
    return !error;
  } catch {
    return false;
  }
}

export async function POST(req: NextRequest) {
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

  const result = await can("member.invite", {
    userId: session.user.id,
    churchId: membership.churchId,
    roles: membership.roles,
  });
  if (!result.allowed) {
    return NextResponse.json({ error: result.reason ?? "Forbidden" }, { status: 403 });
  }

  const body = (await req.json().catch(() => null)) as { email?: string; role?: Role } | null;
  if (!body?.email || typeof body.email !== "string") {
    return NextResponse.json({ error: "email is required" }, { status: 400 });
  }
  if (!body.role || !INVITABLE_ROLES.includes(body.role)) {
    return NextResponse.json(
      { error: `role must be one of: ${INVITABLE_ROLES.join(", ")}` },
      { status: 400 },
    );
  }

  const emailLower = body.email.trim().toLowerCase();
  const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  if (!emailRegex.test(emailLower)) {
    return NextResponse.json({ error: "Invalid email address" }, { status: 400 });
  }

  // A suspended or removed member may be invited back; an active one may not,
  // and a former owner only by an owner, who alone may decide their new role.
  const existingUser = await (db.user.findUnique as PrismaBypass)({
    where: { email: emailLower },
    select: { id: true },
    _bypassTenancyCheck: true,
  });

  if (existingUser) {
    const existingMembership = await (db.membership.findFirst as PrismaBypass)({
      where: {
        userId: existingUser.id,
        churchId: membership.churchId,
      },
      _bypassTenancyCheck: true,
    });
    if (existingMembership?.status === "ACTIVE") {
      return NextResponse.json(
        { error: "This user already has an active membership" },
        { status: 409 },
      );
    }
    if (existingMembership?.roles.includes("OWNER") && !membership.roles.includes("OWNER")) {
      return NextResponse.json(
        { error: "This person was an owner of this church. Only an owner can invite them back." },
        { status: 403 },
      );
    }
  }

  // Check for a pending invitation for this email
  const pendingInvitation = await (db.invitation.findFirst as PrismaBypass)({
    where: {
      churchId: membership.churchId,
      email: emailLower,
      status: "PENDING",
      expiresAt: { gt: new Date() },
    },
    _bypassTenancyCheck: true,
  });
  if (pendingInvitation) {
    return NextResponse.json(
      { error: "A pending invitation already exists for this email" },
      { status: 409 },
    );
  }

  // Last, so that a request refused above uses none of the hour's invitations.
  if (!(await withinLimits([[`invites:${membership.churchId}`, INVITES_PER_HOUR]]))) {
    return NextResponse.json(
      { error: "Too many invitations at once. Try again in an hour." },
      { status: 429 },
    );
  }

  const token = randomBytes(32).toString("hex");
  const expiresAt = new Date(Date.now() + INVITATION_TTL_DAYS * 24 * 60 * 60 * 1000);

  const invitation = await (db.invitation.create as PrismaBypass)({
    data: {
      churchId: membership.churchId,
      email: emailLower,
      role: body.role,
      token,
      status: "PENDING",
      sentById: session.user.id,
      expiresAt,
    },
    select: {
      id: true,
      email: true,
      role: true,
      status: true,
      createdAt: true,
      expiresAt: true,
    },
    _bypassTenancyCheck: true,
  });

  const base = await addressOfChurch(membership.churchId, appBaseUrl());
  const inviteUrl = `${base}/invite/${token}`;
  const sent = await sendInvitation(emailLower, body.role, inviteUrl);
  // With no email, the inviter is the only one who can pass the link on.
  return NextResponse.json(sent ? invitation : { ...invitation, inviteUrl }, { status: 201 });
}
