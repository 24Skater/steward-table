"use client";

import { ModifierDialog } from "@/components/storefront/modifier-dialog";
import { useStorefrontStrings } from "@/components/storefront/storefront-locale-provider";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { type CartItem, useCart } from "@/hooks/use-cart";
import type { CartModifier } from "@/hooks/use-cart";
import { Minus, Plus, ShoppingCart, X } from "lucide-react";
import Link from "next/link";
import { useEffect, useRef, useState } from "react";

interface CartShellProps {
  churchSlug: string;
}

function formatCents(cents: number): string {
  return `$${(cents / 100).toFixed(2)}`;
}

function useIsDesktop() {
  const [isDesktop, setIsDesktop] = useState(false);
  useEffect(() => {
    const mq = window.matchMedia("(min-width: 640px)");
    setIsDesktop(mq.matches);
    const handler = (e: MediaQueryListEvent) => setIsDesktop(e.matches);
    mq.addEventListener("change", handler);
    return () => mq.removeEventListener("change", handler);
  }, []);
  return isDesktop;
}

export function CartShell({ churchSlug }: CartShellProps) {
  const [open, setOpen] = useState(false);
  const [editingItem, setEditingItem] = useState<CartItem | null>(null);
  const isDesktop = useIsDesktop();
  const headerButton = useRef<HTMLButtonElement>(null);
  const { items, removeItem, updateQuantity, updateItem, total } = useCart();
  const s = useStorefrontStrings();

  function buildInitialSelections(item: CartItem): Record<string, string[]> {
    if (!item.modifierGroupDefs || item.modifiers.length === 0) return {};
    const result: Record<string, string[]> = {};
    for (const group of item.modifierGroupDefs) {
      const selectedOptionIds = item.modifiers
        .map(
          (mod) =>
            group.options.find(
              (opt) => opt.name === mod.optionName && opt.priceDelta === mod.priceDelta,
            )?.id,
        )
        .filter((id): id is string => id !== undefined);
      if (selectedOptionIds.length > 0) result[group.id] = selectedOptionIds;
    }
    return result;
  }

  function handleEditConfirm(modifiers: CartModifier[], unitPrice: number, qty: number) {
    if (!editingItem) return;
    updateItem(editingItem.id, modifiers, unitPrice, qty);
    setEditingItem(null);
  }
  const count = items.reduce((s, i) => s + i.quantity, 0);

  return (
    <>
      {/* Header cart button */}
      <button
        ref={headerButton}
        type="button"
        onClick={() => setOpen(true)}
        className="relative inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-3 py-2 text-sm font-medium text-slate-700 shadow-sm transition-colors hover:bg-slate-50"
      >
        <ShoppingCart className="h-4 w-4" />
        <span>{s.cart}</span>
        {count > 0 && (
          <>
            <span
              className="flex h-5 min-w-5 items-center justify-center rounded-full px-1 text-xs font-semibold text-white"
              style={{ backgroundColor: "var(--color-accent, #10b981)" }}
            >
              {count}
            </span>
            <span
              className="hidden text-xs font-semibold sm:inline"
              style={{ color: "var(--color-accent, #10b981)" }}
            >
              {formatCents(total)}
            </span>
          </>
        )}
      </button>

      {/* Sticky bottom bar — visible when cart is non-empty */}
      {count > 0 && (
        <div className="fixed bottom-0 left-0 right-0 z-50 px-4 pb-4">
          <button
            type="button"
            onClick={() => setOpen(true)}
            className="flex w-full items-center justify-between rounded-xl px-4 py-3.5 shadow-lg transition-opacity hover:opacity-90"
            style={{ backgroundColor: "var(--color-accent, #10b981)" }}
          >
            <div className="flex items-center gap-2">
              <span className="flex h-6 min-w-6 items-center justify-center rounded-full bg-white/25 px-1.5 text-xs font-bold text-white">
                {count}
              </span>
              <span className="text-sm font-semibold text-white">{s.viewCartBar}</span>
            </div>
            <span className="text-sm font-semibold text-white">{formatCents(total)}</span>
          </button>
        </div>
      )}

      {/* Edit modifier drawer — opens on top of the cart drawer */}
      {editingItem?.modifierGroupDefs && (
        <ModifierDialog
          open={!!editingItem}
          onClose={() => setEditingItem(null)}
          itemName={editingItem.itemName}
          itemBasePrice={editingItem.basePrice}
          modifierGroups={editingItem.modifierGroupDefs}
          initialSelections={buildInitialSelections(editingItem)}
          initialQuantity={editingItem.quantity}
          confirmLabel="Update"
          onConfirm={handleEditConfirm}
        />
      )}

      {/* Cart drawer — bottom-sheet on mobile, right-side panel on desktop */}
      <Sheet open={open} onOpenChange={setOpen}>
        <SheetContent
          side={isDesktop ? "right" : "bottom"}
          // There is no SheetTrigger, so without this a keyboard user lands on the page body.
          onCloseAutoFocus={(e) => {
            e.preventDefault();
            headerButton.current?.focus();
          }}
          className={
            isDesktop
              ? "w-[420px] max-w-full overflow-y-auto px-0 pb-0 pt-0"
              : "max-h-[90vh] overflow-y-auto rounded-t-2xl px-0 pb-0 pt-0"
          }
        >
          {/* Drag handle — mobile only */}
          {!isDesktop && (
            <div className="flex justify-center pb-2 pt-3">
              <div className="h-1 w-10 rounded-full bg-slate-200" />
            </div>
          )}

          <SheetHeader className={`px-5 pb-3 ${isDesktop ? "pt-6" : ""}`}>
            <SheetTitle className="text-left text-lg font-bold text-slate-800">
              {s.yourOrder}
            </SheetTitle>
          </SheetHeader>

          {items.length === 0 ? (
            <div className="flex flex-col items-center justify-center py-16 text-center">
              <p className="text-slate-500">{s.emptyCart}</p>
              <button
                type="button"
                onClick={() => setOpen(false)}
                className="mt-4 text-sm underline-offset-2 hover:underline"
                style={{ color: "var(--color-accent, #10b981)" }}
              >
                {s.browseMenu}
              </button>
            </div>
          ) : (
            <>
              {items.some((item) => item.catalogId !== items[0]?.catalogId) && (
                <p
                  role="status"
                  className="mx-5 mb-1 rounded-lg bg-amber-50 px-4 py-2.5 text-sm text-amber-800"
                >
                  {s.mixedSales}
                </p>
              )}

              <ul className="divide-y divide-slate-100 px-5">
                {items.map((item) => {
                  const canEdit = !!item.modifierGroupDefs?.length;
                  return (
                    <li key={item.id} className="py-4">
                      <div className="flex items-start justify-between gap-3">
                        <div
                          className={`flex-1 min-w-0 ${canEdit ? "cursor-pointer" : ""}`}
                          onClick={canEdit ? () => setEditingItem(item) : undefined}
                          role={canEdit ? "button" : undefined}
                          tabIndex={canEdit ? 0 : undefined}
                          onKeyDown={
                            canEdit
                              ? (e) => {
                                  if (e.key === "Enter" || e.key === " ") setEditingItem(item);
                                }
                              : undefined
                          }
                          aria-label={canEdit ? `Edit ${item.itemName}` : undefined}
                        >
                          <div className="flex items-center gap-1.5">
                            <p className="truncate font-medium text-slate-800">{item.itemName}</p>
                            {item.catalogId !== items[0]?.catalogId && (
                              <span className="shrink-0 text-xs font-medium text-amber-800">
                                {s.separateSale}
                              </span>
                            )}
                            {canEdit && (
                              <span className="shrink-0 text-xs text-slate-400 underline underline-offset-2">
                                {s.editItem}
                              </span>
                            )}
                          </div>
                          {item.modifiers.length > 0 && (
                            <p className="mt-0.5 truncate text-xs text-slate-400">
                              {item.modifiers.map((m) => m.optionName).join(", ")}
                            </p>
                          )}
                        </div>
                        <div className="flex items-center gap-3 shrink-0">
                          <span className="text-sm font-semibold text-slate-700">
                            {formatCents(item.totalPrice)}
                          </span>
                          <button
                            type="button"
                            onClick={() => removeItem(item.id)}
                            aria-label="Remove item"
                            className="text-slate-300 transition-colors hover:text-rose-400"
                          >
                            <X className="h-4 w-4" />
                          </button>
                        </div>
                      </div>

                      <div className="mt-2 flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => updateQuantity(item.id, item.quantity - 1)}
                          aria-label="Decrease quantity"
                          className="flex h-7 w-7 items-center justify-center rounded-full border border-slate-200 text-slate-600 transition-colors hover:bg-slate-50"
                        >
                          <Minus className="h-3 w-3" />
                        </button>
                        <span className="w-5 text-center text-sm font-medium text-slate-800">
                          {item.quantity}
                        </span>
                        <button
                          type="button"
                          onClick={() => updateQuantity(item.id, item.quantity + 1)}
                          aria-label="Increase quantity"
                          className="flex h-7 w-7 items-center justify-center rounded-full border border-slate-200 text-slate-600 transition-colors hover:bg-slate-50"
                        >
                          <Plus className="h-3 w-3" />
                        </button>
                      </div>
                    </li>
                  );
                })}
              </ul>

              {/* Subtotal + checkout */}
              <div className="sticky bottom-0 bg-white border-t border-slate-100 px-5 pb-8 pt-4">
                <div className="mb-4 flex items-center justify-between">
                  <span className="font-medium text-slate-700">{s.subtotal}</span>
                  <span className="font-semibold text-slate-900">{formatCents(total)}</span>
                </div>
                <Link href={`/${churchSlug}/checkout`} onClick={() => setOpen(false)}>
                  <Button
                    className="w-full py-6 text-base font-semibold text-white"
                    style={{ backgroundColor: "var(--color-accent, #10b981)" }}
                  >
                    {s.proceedToCheckout}
                  </Button>
                </Link>
                <button
                  type="button"
                  onClick={() => setOpen(false)}
                  className="mt-3 w-full text-center text-sm text-slate-400 hover:text-slate-600"
                >
                  {s.continueShopping}
                </button>
              </div>
            </>
          )}
        </SheetContent>
      </Sheet>
    </>
  );
}
