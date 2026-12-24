import { KitchenDisplay } from "@/components/kitchen/kitchen-display";
import { requireActiveMembership } from "@/lib/auth/helpers";
import { db } from "@/lib/db";
import { can } from "@/lib/rbac/can";
import { churchZone } from "@/lib/time/church-zone";
import { notFound } from "next/navigation";

export default async function KitchenSlugPage({
  params,
}: {
  params: Promise<{ slug: string }>;
}) {
  const { session, membership } = await requireActiveMembership();
  const { allowed } = await can("order.kitchen", {
    userId: session.user?.id ?? "",
    churchId: membership.churchId,
    roles: membership.roles,
  });
  if (!allowed) {
    return (
      <p className="p-6 text-slate-700">
        Your role does not include the kitchen. Ask an administrator if you need it.
      </p>
    );
  }

  const { slug } = await params;
  const kitchen = await db.kitchen.findFirst({
    where: { churchId: membership.churchId, slug },
    select: { name: true, slug: true },
  });
  if (!kitchen) notFound();

  return (
    <KitchenDisplay
      slug={kitchen.slug}
      kitchenName={kitchen.name}
      timeZone={await churchZone(membership.churchId)}
    />
  );
}
