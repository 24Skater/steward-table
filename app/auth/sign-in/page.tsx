import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Separator } from "@/components/ui/separator";
import { auth, signIn } from "@/lib/auth";
import { isGoogleOffered } from "@/lib/auth/google";
import { safePath } from "@/lib/auth/safe-path";
import { isLocalPasswordLoginAllowed, isSsoConfigured, ssoButtonLabel } from "@/lib/auth/sso";
import type { Route } from "next";
import { AuthError } from "next-auth";
import { redirect } from "next/navigation";

const DEFAULT_REDIRECT = "/orders" satisfies Route;

/** A new church's owner has no earlier way in, so name the ones this server offers. */
function googleNotLinked(): string {
  const ways = [
    isSsoConfigured() ? `“${ssoButtonLabel()}”` : null,
    process.env.RESEND_API_KEY ? "the emailed link" : null,
  ].filter(Boolean);
  const next = ways.length
    ? `Use ${ways.join(" or ")} below.`
    : "Sign in another way, or tell your administrator.";
  return `That address is not connected to Google here. ${next}`;
}

export default async function SignInPage({
  searchParams,
}: {
  searchParams: Promise<{ callbackUrl?: string; error?: string }>;
}) {
  const session = await auth();
  const { callbackUrl, error } = await searchParams;

  const destination = safePath(callbackUrl, DEFAULT_REDIRECT) as Route;

  if (session?.user?.id) {
    redirect(destination);
  }

  const sso = isSsoConfigured();
  const passwords = isLocalPasswordLoginAllowed();
  const google = isGoogleOffered();

  return (
    <div className="min-h-screen flex items-center justify-center bg-slate-50 px-4">
      <div className="w-full max-w-sm space-y-6">
        {/* Wordmark */}
        <div className="text-center space-y-1">
          <h1 className="text-2xl font-semibold tracking-tight text-slate-900">Steward · Table</h1>
          <p className="text-sm text-slate-500">Order management for churches and ministries</p>
        </div>

        <Card className="border-slate-200 shadow-sm">
          <CardHeader className="space-y-1 pb-4">
            {/*
              A real h2 rather than CardTitle, which renders a div. Without it
              the only heading on this page was the wordmark, and a screen
              reader had no way to know what the page was for. Biome's
              useSemanticElements rule is right that a heading role on a div is
              the wrong way to fix that.
            */}
            <h2 className="text-lg font-medium tracking-tight text-slate-800">Sign in</h2>
            <CardDescription className="text-slate-500">
              {sso
                ? "Use single sign-on, or the email and password you already had."
                : google
                  ? "Use your email and password or continue with Google."
                  : "Use your email and password, or a sign-in link."}
            </CardDescription>
          </CardHeader>
          <CardContent className="space-y-4">
            {/* Error banner */}
            {error && (
              <div className="rounded-md bg-red-50 border border-red-200 px-3 py-2 text-sm text-red-700">
                {error === "CredentialsSignin"
                  ? "Incorrect email or password."
                  : error === "OAuthAccountNotLinked"
                    ? googleNotLinked()
                    : error === "AccessDenied"
                      ? "That address is not verified with the identity provider yet. Verify it there, or sign in below the way you did before."
                      : error === "Configuration"
                        ? "Sign-in by email is not set up on this server. Sign in another way, or tell your administrator."
                        : error === "BadAddress"
                          ? "That does not look like an email address. Check it and try again."
                          : error === "TooManyLinks"
                            ? "Too many sign-in links were asked for. Use the newest one in your email, or try again in an hour."
                            : "Something went wrong. Please try again."}
              </div>
            )}

            {/*
              Single sign-on first, because it is the recommendation - but on
              the same screen as every other way in, not behind a disclosure.
              The paths below it are the ones that still work when the identity
              provider does not, which is exactly when somebody will be hunting
              for them.
            */}
            {sso && (
              <form
                action={async () => {
                  "use server";
                  await signIn("auth0", { redirectTo: destination });
                }}
              >
                <Button
                  type="submit"
                  className="w-full h-11 bg-slate-900 hover:bg-slate-800 text-white font-medium"
                >
                  {ssoButtonLabel()}
                </Button>
              </form>
            )}

            {/* Credentials form */}
            {passwords && (
              <form
                action={async (formData: FormData) => {
                  "use server";
                  const email = formData.get("email") as string;
                  const password = formData.get("password") as string;
                  try {
                    await signIn("credentials", {
                      email,
                      password,
                      redirectTo: destination,
                    });
                  } catch (error) {
                    if (error instanceof AuthError) {
                      redirect(
                        `/auth/sign-in?error=${error.type}&callbackUrl=${encodeURIComponent(destination)}` as Route,
                      );
                    }
                    throw error;
                  }
                }}
                className="space-y-3"
              >
                <div className="space-y-1.5">
                  <Label htmlFor="email" className="text-sm font-medium text-slate-700">
                    Email
                  </Label>
                  <Input
                    id="email"
                    name="email"
                    type="email"
                    autoComplete="email"
                    required
                    placeholder="you@church.org"
                    className="h-10 border-slate-300 focus:border-slate-500"
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="password" className="text-sm font-medium text-slate-700">
                    Password
                  </Label>
                  <Input
                    id="password"
                    name="password"
                    type="password"
                    autoComplete="current-password"
                    required
                    className="h-10 border-slate-300 focus:border-slate-500"
                  />
                </div>
                <Button
                  type="submit"
                  variant={sso ? "outline" : "default"}
                  className={
                    sso
                      ? "w-full h-11 border-slate-300 text-slate-700 hover:bg-slate-50 font-medium"
                      : "w-full h-11 bg-slate-900 hover:bg-slate-800 text-white font-medium"
                  }
                >
                  Sign in
                </Button>
              </form>
            )}

            <div className="relative">
              <div className="absolute inset-0 flex items-center">
                <Separator className="w-full" />
              </div>
              <div className="relative flex justify-center text-xs uppercase">
                <span className="bg-white px-2 text-slate-400">or</span>
              </div>
            </div>

            {/* Google sign-in */}
            {google && (
              <form
                action={async () => {
                  "use server";
                  await signIn("google", { redirectTo: destination });
                }}
              >
                <Button
                  type="submit"
                  variant="outline"
                  className="w-full h-11 border-slate-300 text-slate-700 hover:bg-slate-50 font-medium"
                >
                  Continue with Google
                </Button>
              </form>
            )}

            {/* Magic link */}
            <form
              action={async (formData: FormData) => {
                "use server";
                const email = formData.get("magic-email") as string;
                await signIn("resend", { email, redirectTo: destination });
              }}
              className="space-y-3"
            >
              <div className="space-y-1.5">
                <Label htmlFor="magic-email" className="text-sm font-medium text-slate-700">
                  Or get a sign-in link by email
                </Label>
                <div className="flex gap-2">
                  <Input
                    id="magic-email"
                    name="magic-email"
                    type="email"
                    autoComplete="email"
                    placeholder="you@church.org"
                    className="h-10 border-slate-300 focus:border-slate-500"
                  />
                  <Button
                    type="submit"
                    variant="outline"
                    className="h-10 px-4 border-slate-300 text-slate-700 hover:bg-slate-50 shrink-0"
                  >
                    Send link
                  </Button>
                </div>
              </div>
            </form>
          </CardContent>
        </Card>

        <p className="text-center text-xs text-slate-400">
          Member access is by invitation only. Contact your church administrator.
        </p>
        <p className="text-center text-xs text-slate-400">
          Setting up a new church?{" "}
          <a
            href="/auth/sign-in?callbackUrl=%2Fonboarding"
            className="text-slate-600 underline underline-offset-2 hover:text-slate-800"
          >
            Register your organization
          </a>
        </p>
      </div>
    </div>
  );
}
