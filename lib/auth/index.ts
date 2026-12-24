import { churchHostsOn, slugFromHost } from "@/lib/platform/church-host";
import NextAuth from "next-auth";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { authConfig } from "./config";

const nextAuth = NextAuth(authConfig);
export const { handlers, auth, signOut } = nextAuth;

/** Self-hosted in production, where a forged host would be the address emailed. */
function hasNoOwnAddress() {
  // `??` as Auth.js reads them: an empty AUTH_URL hides NEXTAUTH_URL.
  const own = process.env.AUTH_URL ?? process.env.NEXTAUTH_URL;
  return process.env.NODE_ENV === "production" && !churchHostsOn() && !own;
}

/**
 * Auth.js writes the address it emails from the request's headers, and a server
 * action can be posted to a path the middleware never sees.
 */
export const signIn: typeof nextAuth.signIn = async (...args) => {
  if (churchHostsOn() && !slugFromHost(await headers())) {
    throw new Error("Sign-in is not served on this address.");
  }
  if (args[0] === "resend" && hasNoOwnAddress()) {
    console.error("Set NEXTAUTH_URL: sign-in links are not sent without it.");
    redirect("/auth/sign-in?error=Configuration");
  }
  return nextAuth.signIn(...args);
};

export type { Session } from "next-auth";
