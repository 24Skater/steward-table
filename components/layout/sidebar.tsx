"use client";

import { NotificationBell } from "@/components/layout/notification-bell";
import { Sheet, SheetContent, SheetTitle, SheetTrigger } from "@/components/ui/sheet";
import { signOutAction } from "@/lib/auth/actions";
import type { Role } from "@/lib/auth/types";
import { ADMIN_UP, type NavLink, STAFF_UP, linksFor } from "@/lib/rbac/nav";
import { cn } from "@/lib/utils";
import {
  BarChart3,
  BookOpen,
  ChefHat,
  ClipboardList,
  LogOut,
  type LucideIcon,
  Menu,
  Package,
  Search,
  Settings,
  SlidersHorizontal,
  Truck,
  UserCircle,
  Users,
  Users2,
  UtensilsCrossed,
} from "lucide-react";
import type { Route } from "next";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { useEffect, useState } from "react";

interface SidebarLink extends NavLink {
  href: Route;
  icon: LucideIcon;
}

const NAV_ITEMS: SidebarLink[] = [
  { href: "/orders", label: "Orders", icon: ClipboardList, only: STAFF_UP },
  { href: "/kitchen", label: "Kitchen", icon: ChefHat, only: [...STAFF_UP, "COOK"] },
  { href: "/d", label: "My deliveries", icon: Truck, only: ["DRIVER"] },
  { href: "/catalog", label: "Catalog", icon: BookOpen },
  { href: "/menu", label: "Menu Items", icon: UtensilsCrossed, only: ADMIN_UP },
  { href: "/modifier-groups", label: "Modifiers", icon: SlidersHorizontal, only: ADMIN_UP },
  { href: "/customers", label: "Customers", icon: Users, only: STAFF_UP },
  { href: "/inventory", label: "Inventory", icon: Package },
  { href: "/drivers", label: "Drivers", icon: Truck, only: [...STAFF_UP, "DRIVER"] },
  { href: "/reports", label: "Reports", icon: BarChart3 },
  { href: "/team", label: "Team", icon: Users2, only: ADMIN_UP },
];

const BOTTOM_ITEMS: SidebarLink[] = [
  { href: "/profile", label: "My Profile", icon: UserCircle },
  { href: "/settings", label: "Settings", icon: Settings, only: ADMIN_UP },
];

interface SidebarProps {
  roles: Role[];
  churchName?: string;
  /** A console is configured, so a POST to a page can be refused. */
  hosted?: boolean;
}

const SIGN_OUT_CLASS =
  "flex items-center gap-3 px-3 py-2 rounded-md text-sm font-medium transition-colors min-h-[44px] w-full text-left text-slate-400 hover:text-slate-100 hover:bg-slate-800/60";

/** A column on a wide screen; on a narrow one, a bar with a button that opens it. */
export function Sidebar(props: SidebarProps) {
  const pathname = usePathname();
  const [open, setOpen] = useState(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: closes when the page changes
  useEffect(() => setOpen(false), [pathname]);

  return (
    <>
      <aside className="hidden md:flex flex-col w-56 shrink-0 bg-slate-900 text-slate-100">
        <SidebarContent {...props} />
      </aside>
      <header className="md:hidden flex items-center gap-2 h-12 px-2 shrink-0 bg-slate-900 text-slate-100">
        <Sheet open={open} onOpenChange={setOpen}>
          <SheetTrigger
            aria-label="Open menu"
            className="flex h-11 w-11 shrink-0 items-center justify-center rounded-md hover:bg-slate-800"
          >
            <Menu size={20} aria-hidden="true" />
          </SheetTrigger>
          <SheetContent
            side="left"
            aria-describedby={undefined}
            // The last classes give the sheet's close button a target a finger can hit.
            className="flex w-64 flex-col gap-0 overflow-y-auto border-slate-800 bg-slate-900 p-0 text-slate-100 [&>button]:right-0.5 [&>button]:top-0.5 [&>button]:flex [&>button]:h-11 [&>button]:w-11 [&>button]:items-center [&>button]:justify-center"
          >
            <SheetTitle className="sr-only">Menu</SheetTitle>
            <SidebarContent {...props} onLeave={() => setOpen(false)} />
          </SheetContent>
        </Sheet>
        <p className="truncate text-sm font-medium">{props.churchName ?? "Steward · Table"}</p>
      </header>
    </>
  );
}

function SidebarContent({
  roles,
  churchName,
  hosted,
  onLeave,
}: SidebarProps & { onLeave?: () => void }) {
  const pathname = usePathname();

  return (
    <>
      {/* Header */}
      <div className="px-4 py-4 pr-12 md:pr-4 border-b border-slate-800">
        <p className="text-xs font-medium text-slate-400 uppercase tracking-wider truncate">
          {churchName ?? "Steward · Table"}
        </p>
      </div>

      {/* Command palette trigger */}
      <div className="px-2 py-2 border-b border-slate-800">
        <button
          type="button"
          onClick={() => {
            onLeave?.();
            const evt = new KeyboardEvent("keydown", { key: "k", ctrlKey: true, bubbles: true });
            window.dispatchEvent(evt);
          }}
          className="flex w-full items-center gap-2 rounded-md bg-slate-800/60 px-3 py-2 text-xs text-slate-400 hover:bg-slate-800 hover:text-slate-200 transition-colors"
          aria-label="Open command palette (Ctrl+K)"
        >
          <Search size={13} strokeWidth={2} aria-hidden="true" />
          <span className="flex-1 text-left">Search…</span>
          <kbd className="font-mono text-[10px] opacity-60">⌘K</kbd>
        </button>
      </div>

      {/* Main nav */}
      <nav className="flex-1 overflow-y-auto py-3 px-2" aria-label="Dashboard navigation">
        <ul className="space-y-0.5">
          {linksFor(NAV_ITEMS, roles).map(({ href, label, icon: Icon }) => {
            const isActive = pathname === href || pathname.startsWith(`${href}/`);
            return (
              <li key={href}>
                <Link
                  href={href}
                  // The page being on already, no change of path would close the menu.
                  onClick={onLeave}
                  className={cn(
                    "flex items-center gap-3 px-3 py-2 rounded-md text-sm font-medium transition-colors min-h-[44px]",
                    isActive
                      ? "bg-slate-800 text-white"
                      : "text-slate-400 hover:text-slate-100 hover:bg-slate-800/60",
                  )}
                  aria-current={isActive ? "page" : undefined}
                >
                  <Icon size={18} strokeWidth={1.75} aria-hidden="true" />
                  {label}
                </Link>
              </li>
            );
          })}
        </ul>
      </nav>

      {/* Bottom nav */}
      <div className="border-t border-slate-800 py-3 px-2 space-y-0.5">
        {/* Notification bell */}
        <div className="px-1">
          <NotificationBell />
        </div>

        {linksFor(BOTTOM_ITEMS, roles).map(({ href, label, icon: Icon }) => {
          const isActive = pathname === href;
          return (
            <Link
              key={href}
              href={href}
              onClick={onLeave}
              className={cn(
                "flex items-center gap-3 px-3 py-2 rounded-md text-sm font-medium transition-colors min-h-[44px]",
                isActive
                  ? "bg-slate-800 text-white"
                  : "text-slate-400 hover:text-slate-100 hover:bg-slate-800/60",
              )}
              aria-current={isActive ? "page" : undefined}
            >
              <Icon size={18} strokeWidth={1.75} aria-hidden="true" />
              {label}
            </Link>
          );
        })}

        {/* Sign out */}
        {hosted ? (
          // Signing out must work while read-only, so it cannot be a server action here.
          <a href="/auth/signout?callbackUrl=/auth/sign-in" className={SIGN_OUT_CLASS}>
            <LogOut size={18} strokeWidth={1.75} aria-hidden="true" />
            Sign out
          </a>
        ) : (
          <form action={signOutAction}>
            <button type="submit" className={SIGN_OUT_CLASS}>
              <LogOut size={18} strokeWidth={1.75} aria-hidden="true" />
              Sign out
            </button>
          </form>
        )}
      </div>
    </>
  );
}
