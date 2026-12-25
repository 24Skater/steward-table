import type { Role } from "@/lib/auth/types";

// Which roles are offered a link. A plain check, not can(): that writes an audit
// denial, and these are asked on every page view. The pages still decide for themselves.
export const STAFF_UP: Role[] = ["OWNER", "ADMIN", "STAFF"];
export const ADMIN_UP: Role[] = ["OWNER", "ADMIN"];

export interface NavLink {
  href: string;
  label: string;
  /** Left out: everyone. */
  only?: readonly Role[];
}

export const linksFor = <T extends { only?: readonly Role[] }>(
  links: readonly T[],
  roles: readonly Role[],
) => links.filter(({ only }) => !only || only.some((role) => roles.includes(role)));
