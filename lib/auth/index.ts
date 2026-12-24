import { churchHostsOn, slugFromHost } from "@/lib/platform/church-host";
import NextAuth from "next-auth";
import { headers } from "next/headers";
import { authConfig } from "./config";

const nextAuth = NextAuth(authConfig);
export const { handlers, auth, signOut } = nextAuth;

/**
 * Auth.js writes the address it emails from the request's headers, and a server
 * action can be posted to a path the middleware never sees.
 */
export const signIn: typeof nextAuth.signIn = async (...args) => {
  if (churchHostsOn() && !slugFromHost(await headers())) {
    throw new Error("Sign-in is not served on this address.");
  }
  return nextAuth.signIn(...args);
};

export type { Session } from "next-auth";
