"use client";

import { useParams } from "next/navigation";
import { useMemo, useSyncExternalStore } from "react";

export interface CartModifier {
  groupName: string;
  optionName: string;
  priceDelta: number;
}

export interface CartModifierOption {
  id: string;
  name: string;
  priceDelta: number;
  isDefault: boolean;
}

export interface CartModifierGroupDef {
  id: string;
  name: string;
  minSelections: number;
  maxSelections: number;
  isRequired: boolean;
  options: CartModifierOption[];
}

export interface CartItem {
  id: string;
  itemId: string;
  catalogId: string;
  itemName: string;
  quantity: number;
  basePrice: number; // cents
  modifiers: CartModifier[];
  totalPrice: number; // cents, (basePrice + sum(priceDelta)) * quantity
  modifierGroupDefs?: CartModifierGroupDef[]; // for in-cart editing
}

const CHANGED = "steward-cart-changed";

/** Carts that storage refused to take (full or blocked), kept for this page only. */
const unsaved = new Map<string, string>();

function read(key: string): string | null {
  try {
    return unsaved.get(key) ?? localStorage.getItem(key);
  } catch {
    return null;
  }
}

function parse(raw: string | null): CartItem[] {
  try {
    const items: unknown = JSON.parse(raw ?? "[]");
    return Array.isArray(items) ? (items as CartItem[]) : [];
  } catch {
    // Corrupted storage — start fresh
    return [];
  }
}

/** Changes what is stored now, not what a component last rendered, so no copy can overwrite another. */
function change(key: string, next: (items: CartItem[]) => CartItem[]) {
  const raw = JSON.stringify(next(parse(read(key))));
  try {
    localStorage.setItem(key, raw);
    unsaved.delete(key);
  } catch {
    unsaved.set(key, raw);
  }
  window.dispatchEvent(new Event(CHANGED));
}

// "storage" is how other tabs report a change; this tab has to report its own.
function subscribe(onChange: () => void) {
  window.addEventListener("storage", onChange);
  window.addEventListener(CHANGED, onChange);
  return () => {
    window.removeEventListener("storage", onChange);
    window.removeEventListener(CHANGED, onChange);
  };
}

export function useCart() {
  // Path-based storefronts share one origin, so each church needs its own key.
  const { churchSlug } = useParams<{ churchSlug: string }>();
  const key = `steward-cart:${churchSlug}`;
  const raw = useSyncExternalStore(
    subscribe,
    () => read(key),
    () => null,
  );
  const items = useMemo(() => parse(raw), [raw]);

  const addItem = (item: Omit<CartItem, "id">) =>
    change(key, (current) => [...current, { ...item, id: crypto.randomUUID() }]);

  const removeItem = (id: string) => change(key, (current) => current.filter((i) => i.id !== id));

  const updateQuantity = (id: string, quantity: number) => {
    if (quantity <= 0) {
      removeItem(id);
      return;
    }
    change(key, (current) =>
      current.map((i) => {
        if (i.id !== id) return i;
        const unitPrice = i.basePrice + i.modifiers.reduce((s, m) => s + m.priceDelta, 0);
        return { ...i, quantity, totalPrice: unitPrice * quantity };
      }),
    );
  };

  const updateItem = (id: string, modifiers: CartModifier[], unitPrice: number, quantity: number) =>
    change(key, (current) =>
      current.map((i) =>
        i.id === id ? { ...i, modifiers, totalPrice: unitPrice * quantity, quantity } : i,
      ),
    );

  const clearCart = () => change(key, () => []);

  /** Takes the server's new prices, one for each line in cart order. */
  const reprice = (prices: Pick<CartItem, "basePrice" | "modifiers">[]) =>
    change(key, (current) =>
      current.map((item, i) => {
        const price = prices[i];
        if (!price) return item;
        const unit = price.modifiers.reduce((s, m) => s + m.priceDelta, price.basePrice);
        return { ...item, ...price, totalPrice: unit * item.quantity };
      }),
    );

  const total = items.reduce((sum, item) => sum + item.totalPrice, 0);

  return { items, addItem, removeItem, updateQuantity, updateItem, reprice, clearCart, total };
}
