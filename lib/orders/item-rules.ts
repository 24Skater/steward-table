/** What a shopper is held to for one menu item. Staff and volunteers may sell past these. */

import { saleHasClosed, saleNotYetOpen } from "@/lib/orders/sale-window";

export interface MenuRules {
  isAvailable: boolean;
  catalog: { opensAt: Date | null; closesAt: Date | null };
  item: {
    status: string;
    modifierGroups: {
      overrideIsRequired: boolean | null;
      overrideMin: number | null;
      overrideMax: number | null;
      group: {
        name: string;
        defaultIsRequired: boolean;
        defaultMinSelections: number;
        defaultMaxSelections: number;
        options: { id: string }[];
      };
    }[];
  };
}

function choiceRefusal(entry: MenuRules, name: string, taken: Set<string>): string | null {
  for (const { group, ...own } of entry.item.modifierGroups) {
    const chosen = group.options.filter((o) => taken.has(o.id)).length;
    // The same reading of "required" as the storefront's dialog.
    const required = own.overrideIsRequired ?? group.defaultIsRequired;
    const wanted = Math.max(own.overrideMin ?? group.defaultMinSelections, 1);
    const min = required ? Math.min(wanted, group.options.length) : 0;
    const max = own.overrideMax ?? group.defaultMaxSelections;
    const rule =
      chosen < min ? `at least ${min}` : max > 0 && chosen > max ? `at most ${max}` : null;
    if (rule) {
      return `"${name}" takes ${rule} from "${group.name}". Remove it, then add it again with your choices.`;
    }
  }
  return null;
}

export function itemRefusal(entry: MenuRules, name: string, taken: Set<string>): string | null {
  const { opensAt, closesAt } = entry.catalog;
  if (saleHasClosed(closesAt)) return `The sale for "${name}" has closed. Remove it.`;
  if (saleNotYetOpen(opensAt)) return `The sale for "${name}" is not open yet. Try again later.`;
  if (!entry.isAvailable || entry.item.status !== "ACTIVE") {
    return `"${name}" is sold out. Remove it from your order.`;
  }
  return choiceRefusal(entry, name, taken);
}

/** Counts an item across all its lines, so splitting it does not get past the limit. */
export function maxRefusal(
  lines: { itemId: string; itemName: string; quantity: number; max: number | null }[],
): string | null {
  const counts = new Map<string, number>();
  for (const line of lines) {
    const count = (counts.get(line.itemId) ?? 0) + line.quantity;
    counts.set(line.itemId, count);
    if (line.max !== null && count > line.max) {
      return `"${line.itemName}" is limited to ${line.max} per order. Lower the quantity to ${line.max} or fewer.`;
    }
  }
  return null;
}
