"use server";

import { signOut } from "@/lib/auth";

export async function signOutAction() {
  await signOut({ redirectTo: "/auth/sign-in" });
}

/** Signs out, then offers sign-in again on the way back to the same invitation. */
export async function switchAccountForInviteAction(token: string) {
  const back = encodeURIComponent(`/invite/${encodeURIComponent(token)}`);
  await signOut({ redirectTo: `/auth/sign-in?callbackUrl=${back}` });
}
