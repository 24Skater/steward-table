"use client";

import type { Role } from "@/lib/auth/types";
import { ADMIN_UP, type NavLink, STAFF_UP, linksFor } from "@/lib/rbac/nav";
import { Command } from "cmdk";
import type { Route } from "next";
import { useRouter } from "next/navigation";
import { useCallback, useEffect, useState } from "react";

interface NavItem extends NavLink {
  shortcut?: string;
  group: string;
}

const go = (label: string, href: string, only?: Role[]): NavItem => ({
  group: "Navigate",
  label,
  href,
  only,
});
const setting = (label: string, href: string): NavItem => ({
  group: "Settings",
  label,
  href,
  only: ADMIN_UP,
});

const NAV_ITEMS: NavItem[] = [
  go("Dashboard", "/"),
  go("Orders", "/orders", STAFF_UP),
  go("Kitchen Display", "/kitchen", [...STAFF_UP, "COOK"]),
  go("My deliveries", "/d", ["DRIVER"]),
  go("Deliveries", "/deliveries", STAFF_UP),
  go("Customers", "/customers", STAFF_UP),
  go("Menu / Catalog", "/menu", ADMIN_UP),
  go("Inventory", "/inventory"),
  go("Reports", "/reports"),
  go("Drivers", "/drivers", [...STAFF_UP, "DRIVER"]),
  go("Team", "/team", ADMIN_UP),
  setting("Church Settings", "/settings/church"),
  setting("Payment Settings", "/settings/payment"),
  setting("Delivery Zones", "/settings/delivery"),
  setting("Notifications", "/settings/notifications"),
  setting("Staff & Roles", "/settings/staff"),
  setting("Receipt & Tax", "/settings/receipt"),
  setting("Audit Log", "/settings/audit"),
  { group: "Settings", label: "My Profile", href: "/profile" },
];

export function CommandPalette({ roles }: { roles: Role[] }) {
  const [open, setOpen] = useState(false);
  const router = useRouter();

  const openPalette = useCallback(() => setOpen(true), []);

  useEffect(() => {
    function handleKeyDown(e: KeyboardEvent) {
      if ((e.metaKey || e.ctrlKey) && e.key === "k") {
        e.preventDefault();
        setOpen((prev) => !prev);
      }
    }
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, []);

  function handleSelect(href: string) {
    setOpen(false);
    router.push(href as Route);
  }

  const offered = linksFor(NAV_ITEMS, roles);
  const groups = Array.from(new Set(offered.map((i) => i.group)));

  return (
    <>
      {/* Trigger button (visible in sidebar / top bar) */}
      <button
        type="button"
        onClick={openPalette}
        aria-label="Open command palette"
        className="hidden"
        id="command-palette-trigger"
      />

      <Command.Dialog
        open={open}
        onOpenChange={setOpen}
        label="Command palette"
        className="fixed inset-0 z-50 flex items-start justify-center pt-[15vh]"
      >
        {/* Backdrop */}
        {/* biome-ignore lint/a11y/useKeyWithClickEvents: pointer-only backdrop; keyboard users close via Escape */}
        <div
          className="absolute inset-0 bg-black/40 backdrop-blur-sm"
          onClick={() => setOpen(false)}
          aria-hidden
        />

        {/* Panel */}
        <div className="relative z-10 w-full max-w-lg mx-4 rounded-xl border border-slate-200 bg-white shadow-2xl overflow-hidden">
          <Command.Input
            placeholder="Search pages and actions…"
            className="w-full border-b border-slate-200 px-4 py-3 text-sm text-slate-800 placeholder:text-slate-400 focus:outline-none bg-transparent"
          />
          <Command.List className="max-h-80 overflow-y-auto p-2">
            <Command.Empty className="py-8 text-center text-sm text-slate-400">
              No results.
            </Command.Empty>
            {groups.map((group) => (
              <Command.Group
                key={group}
                heading={group}
                className="**:[[cmdk-group-heading]]:px-2 **:[[cmdk-group-heading]]:py-1.5 **:[[cmdk-group-heading]]:text-xs **:[[cmdk-group-heading]]:font-semibold **:[[cmdk-group-heading]]:text-slate-400 **:[[cmdk-group-heading]]:uppercase **:[[cmdk-group-heading]]:tracking-wide"
              >
                {offered
                  .filter((i) => i.group === group)
                  .map((item) => (
                    <Command.Item
                      key={item.href}
                      value={item.label}
                      onSelect={() => handleSelect(item.href)}
                      className="flex cursor-pointer items-center rounded-md px-3 py-2 text-sm text-slate-700 hover:bg-slate-100 data-[selected=true]:bg-slate-100 data-[selected=true]:text-slate-900 transition-colors"
                    >
                      <span className="flex-1">{item.label}</span>
                      {item.shortcut && (
                        <kbd className="ml-auto text-xs text-slate-400 font-mono">
                          {item.shortcut}
                        </kbd>
                      )}
                    </Command.Item>
                  ))}
              </Command.Group>
            ))}
          </Command.List>
          <div className="flex items-center gap-3 border-t border-slate-100 px-4 py-2 text-xs text-slate-400">
            <span>
              <kbd className="font-mono">↑↓</kbd> navigate
            </span>
            <span>
              <kbd className="font-mono">↵</kbd> select
            </span>
            <span>
              <kbd className="font-mono">esc</kbd> close
            </span>
            <span className="ml-auto">
              <kbd className="font-mono">⌘K</kbd>
            </span>
          </div>
        </div>
      </Command.Dialog>
    </>
  );
}
