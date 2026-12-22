import { OnboardingWizard } from "@/components/onboarding/onboarding-wizard";
import { auth } from "@/lib/auth";
import { PLATFORM_ROOT_DOMAIN } from "@/lib/platform-domain";
import { redirect } from "next/navigation";

export default async function OnboardingPage() {
  const session = await auth();

  if (!session?.user?.id) {
    redirect("/auth/sign-in");
  }

  const hasActiveMembership = session.user.memberships?.some(
    (m: { status: string }) => m.status === "ACTIVE",
  );
  if (hasActiveMembership) {
    redirect("/");
  }

  const displayName = session.user.name ?? "";

  return <OnboardingWizard rootDomain={PLATFORM_ROOT_DOMAIN} initialDisplayName={displayName} />;
}
