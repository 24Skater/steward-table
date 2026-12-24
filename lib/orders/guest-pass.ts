/**
 * Who may act on a storefront order without being staff: the browser that
 * placed it, which holds a signed cookie, or the signed-in customer it belongs to.
 */

import { createHmac, timingSafeEqual } from "node:crypto";
import { churchHostsOn } from "@/lib/platform/church-host";
import type { NextResponse } from "next/server";

// The longest self-cancel window a church can set.
const LIFETIME_SECONDS = 24 * 60 * 60;

export const orderPassName = (orderId: string) => `order_pass_${orderId}`;

function sign(orderId: string): string | null {
  const secret = process.env.NEXTAUTH_SECRET || process.env.AUTH_SECRET;
  if (!secret) return null;
  return createHmac("sha256", secret).update(`order-pass:${orderId}`).digest("base64url");
}

export function setOrderPass(res: NextResponse, orderId: string): void {
  const value = sign(orderId);
  if (!value) return;
  res.cookies.set(orderPassName(orderId), value, {
    httpOnly: true,
    sameSite: "lax",
    path: "/",
    maxAge: LIFETIME_SECONDS,
    // A secure cookie would be dropped on an install served over plain http.
    secure: churchHostsOn() || (process.env.NEXTAUTH_URL?.startsWith("https:") ?? false),
  });
}

export function mayActOnOrder(who: {
  orderId: string;
  pass: string | undefined;
  customerUserId: string | null | undefined;
  userId: string | undefined;
}): boolean {
  if (who.userId && who.userId === who.customerUserId) return true;
  const expected = sign(who.orderId);
  if (!expected || !who.pass) return false;
  const given = Buffer.from(who.pass);
  const wanted = Buffer.from(expected);
  return given.length === wanted.length && timingSafeEqual(given, wanted);
}
