import { CommandPalette } from "@/components/layout/command-palette";
import { Sidebar } from "@/components/layout/sidebar";
import { auth } from "@/lib/auth";
import type { SessionMembership } from "@/lib/auth/types";
import { db } from "@/lib/db";
import { platformClient } from "@/lib/platform/entitlements";
import { redirect } from "next/navigation";

export default async function DashboardLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  const session = await auth();
  if (!session?.user?.id) {
    redirect("/auth/sign-in");
  }

  const activeMembership = session.user.memberships?.find(
    (m: SessionMembership) => m.status === "ACTIVE",
  );
  if (!activeMembership) {
    redirect("/onboarding");
  }

  const church = await db.church.findUnique({
    where: { id: activeMembership.churchId },
    select: { name: true },
    ...({ _bypassTenancyCheck: true } as object),
  });

  return (
    <div className="flex flex-col md:flex-row w-full h-screen overflow-hidden bg-slate-100">
      <Sidebar
        roles={activeMembership.roles}
        churchName={church?.name}
        hosted={platformClient() !== null}
      />
      <div className="flex flex-col flex-1 min-w-0 min-h-0 overflow-hidden">
        <main className="flex-1 overflow-y-auto">{children}</main>
      </div>
      <CommandPalette roles={activeMembership.roles} />
    </div>
  );
}
