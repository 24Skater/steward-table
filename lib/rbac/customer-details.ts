import type { SessionMembership } from "@/lib/auth/types";
import { can } from "@/lib/rbac/can";

/**
 * Names, phones, addresses and notes are for whoever serves customers: STAFF and
 * up. A cook has the kitchen screens and a driver their own deliveries.
 */
export async function mayHandleCustomers(
  userId: string,
  { churchId, roles }: Pick<SessionMembership, "churchId" | "roles">,
): Promise<boolean> {
  return (await can("customer.edit", { userId, churchId, roles })).allowed;
}
