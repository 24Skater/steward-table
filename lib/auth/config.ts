import { db } from "@/lib/db";
import { sendWelcomeEmail } from "@/lib/notifications/email";
import { defaultSenderAddress } from "@/lib/platform-domain";
import { churchHostsOn, slugFromHost } from "@/lib/platform/church-host";
import { clientAddress, hashed, withinLimits } from "@/lib/rate-limit";
import { isEmail } from "@/lib/validation/email";
import { PrismaAdapter } from "@auth/prisma-adapter";
import bcrypt from "bcryptjs";
import type { NextAuthConfig } from "next-auth";
import type { Provider } from "next-auth/providers";
import Auth0 from "next-auth/providers/auth0";
import Credentials from "next-auth/providers/credentials";
import Google from "next-auth/providers/google";
import Resend from "next-auth/providers/resend";
import { z } from "zod";
import { isGoogleOffered } from "./google";
import {
  type SsoProfileClaims,
  decideSsoSignIn,
  isLocalPasswordLoginAllowed,
  ssoConfig,
} from "./sso";

const credentialsSchema = z.object({
  email: z.string().email(),
  password: z.string().min(8),
});

/**
 * On a church's own host a session carries only that church, so nothing signed
 * in there can reach another. The middleware has no `headers()` and gets none;
 * it asks about the host's church itself.
 */
async function hostChurchOnly() {
  if (!churchHostsOn()) return {};
  try {
    const { headers } = await import("next/headers");
    return { church: { slug: slugFromHost(await headers()) ?? "" } };
  } catch {
    return { church: { slug: "" } };
  }
}

const credentialsProvider = Credentials({
  name: "credentials",
  credentials: {
    email: { label: "Email", type: "email" },
    password: { label: "Password", type: "password" },
  },
  async authorize(credentials) {
    const parsed = credentialsSchema.safeParse(credentials);
    if (!parsed.success) return null;

    const user = await db.user.findUnique({
      where: { email: parsed.data.email },
      // @ts-expect-error _bypassTenancyCheck is custom middleware flag
      _bypassTenancyCheck: true,
    });

    if (!user?.passwordHash) return null;

    const isValid = await bcrypt.compare(parsed.data.password, user.passwordHash);
    if (!isValid) return null;

    return user;
  },
});

/** Five links an hour to one address, and ten asked for by one client. */
async function mayEmailLink(to: string): Promise<boolean> {
  const { headers } = await import("next/headers");
  const client = clientAddress(await headers());
  return withinLimits([
    [`link:${hashed(to.toLowerCase())}`, 5],
    ...(client ? [[`linker:${hashed(client)}`, 10] as [string, number]] : []),
  ]);
}

/**
 * The providers this deployment offers.
 *
 * Built from the environment rather than listed flat, because three of them are
 * conditional and a provider that is registered but unconfigured fails at the
 * redirect rather than at boot - on somebody else's domain, with an error page
 * this codebase cannot improve.
 *
 * Single sign-on is additive. Google, the emailed link and email-and-password
 * all keep working, and email-and-password only leaves when somebody
 * deliberately sets ALLOW_LOCAL_PASSWORD_LOGIN=false.
 */
function buildProviders(): Provider[] {
  const providers: Provider[] = [
    Resend({
      apiKey: process.env.RESEND_API_KEY,
      from: `Steward · Table <${defaultSenderAddress("noreply")}>`,
    }),
  ];

  if (isGoogleOffered()) {
    providers.push(
      Google({
        clientId: process.env.GOOGLE_CLIENT_ID,
        clientSecret: process.env.GOOGLE_CLIENT_SECRET,
      }),
    );
  }

  const sso = ssoConfig();
  if (sso) {
    providers.push(
      Auth0({
        issuer: sso.issuer,
        clientId: sso.clientId,
        clientSecret: sso.clientSecret,
        // Auth.js checks only PKCE unless told otherwise.
        checks: ["pkce", "state", "nonce"],
        // Linking by address is safe here *only* because `signIn` below refuses
        // any profile whose address the provider has not verified. Removing
        // that check without also removing this flag would let anyone who can
        // assert an address take over the account that already owns it.
        allowDangerousEmailAccountLinking: true,
      }),
    );
  }

  if (isLocalPasswordLoginAllowed()) {
    providers.push(credentialsProvider);
  }

  return providers;
}

export const authConfig: NextAuthConfig = {
  // The route handler lives at `app/auth/[...nextauth]`, not the Auth.js default
  // `app/api/auth/[...nextauth]`. Without this, Auth.js keeps its default
  // `/api/auth` basePath and every session / csrf / callback request 404s with
  // "UnknownAction: Cannot parse action at /auth/session" — sign-in cannot work
  // at all. The custom `pages` paths below are unrelated (those are UI routes).
  basePath: "/auth",
  adapter: PrismaAdapter(db),
  session: {
    strategy: "jwt",
  },
  providers: buildProviders(),
  callbacks: {
    async session({ session, user, token }) {
      // Auth.js uses database sessions with OAuth providers but JWT sessions
      // with the Credentials provider (even when adapter is configured).
      // Support both: database sessions supply `user`, JWT sessions supply `token.sub`.
      const userId = user?.id ?? (token?.sub as string | undefined);
      if (!userId) return session;

      // Attach memberships to session for downstream use
      const memberships = await db.membership.findMany({
        where: {
          userId,
          status: "ACTIVE",
          churchId: { not: undefined },
          ...(await hostChurchOnly()),
        },
        select: {
          id: true,
          churchId: true,
          roles: true,
          status: true,
        },
        // Everything takes "the first membership", so two reads must agree on it.
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
        // @ts-expect-error _bypassTenancyCheck is custom middleware flag
        _bypassTenancyCheck: true,
      });

      return {
        ...session,
        user: {
          ...session.user,
          id: userId,
          memberships,
        },
      };
    },
    async signIn({ account, profile, user, email }) {
      if (!user?.email) return false;

      // Anybody can ask for a link to be emailed to anybody.
      if (email?.verificationRequest) {
        // Refused before counting: respelling an address would dodge its limit.
        if (!isEmail(user.email)) return "/auth/sign-in?error=BadAddress";
        if (!(await mayEmailLink(user.email))) return "/auth/sign-in?error=TooManyLinks";
      }

      // Single sign-on is the one path that can land on an account which
      // already exists, by matching an address. Everything downstream of that
      // match trusts the identity provider's word that the address belongs to
      // whoever is holding it, so refuse when it has not said so.
      if (account?.provider === "auth0") {
        const decision = decideSsoSignIn(profile as SsoProfileClaims | undefined);
        if (!decision.ok) {
          console.warn(`[sso] refused a sign-in: ${decision.reason}`);
          return false;
        }
      }

      return true;
    },
    async redirect({ url, baseUrl }) {
      // Compared by origin: "https://ours.test.evil.test" starts with ours.
      try {
        const target = new URL(url, baseUrl);
        return target.origin === new URL(baseUrl).origin ? target.toString() : baseUrl;
      } catch {
        return baseUrl;
      }
    },
  },
  pages: {
    signIn: "/auth/sign-in",
    error: "/auth/error",
    verifyRequest: "/auth/verify",
  },
  events: {
    async signIn({ user, isNewUser }) {
      if (isNewUser && user.id) {
        await sendWelcomeEmail(user.id);
      }
    },
  },
};
