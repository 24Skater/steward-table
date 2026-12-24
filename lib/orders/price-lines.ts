/**
 * Prices order lines from the database. A request says what was chosen; it
 * never says what that costs.
 */

import { db } from "@/lib/db";
import { translate } from "@/lib/i18n/translate";
import { itemRefusal, maxRefusal } from "@/lib/orders/item-rules";

export interface RequestedLine {
  itemId: string;
  catalogId: string;
  itemName?: string;
  quantity: number;
  modifiers?: { groupName?: string; optionName: string; priceDelta?: number }[];
}

export interface PricedLine {
  itemId: string;
  itemName: string;
  quantity: number;
  unitPrice: number;
  total: number;
  modifiers: { groupName: string; optionName: string; priceDelta: number }[];
}

const unavailable = (line: RequestedLine) => {
  const what = line?.itemName ? `"${line.itemName}"` : "Something in your order";
  return `${what} or one of its extras is no longer available. Remove it from your order and try again.`;
};

type MenuEntry = NonNullable<Awaited<ReturnType<typeof findEntry>>>;

function findEntry(churchId: string, line: RequestedLine, openOnly: boolean) {
  return db.catalogItem.findFirst({
    where: {
      catalogId: line.catalogId,
      itemId: line.itemId,
      deletedAt: null,
      catalog: { churchId, deletedAt: null, ...(openOnly && { status: "OPEN" }) },
      item: { churchId, deletedAt: null },
    },
    select: {
      priceOverride: true,
      isAvailable: true,
      maxQuantityPerOrder: true,
      catalog: { select: { opensAt: true, closesAt: true } },
      item: {
        select: {
          status: true,
          name: true,
          translations: true,
          defaultPrice: true,
          modifierGroups: {
            where: { deletedAt: null, group: { churchId, deletedAt: null } },
            select: {
              overrideIsRequired: true,
              overrideMin: true,
              overrideMax: true,
              group: {
                select: {
                  name: true,
                  defaultIsRequired: true,
                  defaultMinSelections: true,
                  defaultMaxSelections: true,
                  options: {
                    where: { deletedAt: null },
                    select: { id: true, name: true, priceDelta: true },
                  },
                },
              },
            },
          },
        },
      },
    },
  });
}

/** The options chosen, or null when one is not on the item or is chosen twice. */
function chosenOptions(entry: MenuEntry, line: RequestedLine) {
  const offered = entry.item.modifierGroups.flatMap(({ group }) =>
    group.options.map((option) => ({ ...option, groupName: group.name })),
  );
  const taken = new Set<string>();
  const chosen: PricedLine["modifiers"] = [];
  for (const wanted of line.modifiers ?? []) {
    const named = offered.filter(
      (o) =>
        !taken.has(o.id) &&
        o.name === wanted?.optionName &&
        (wanted.groupName === undefined || o.groupName === wanted.groupName),
    );
    // Two groups may use one name: the price shown says which was picked.
    const option = named.find((o) => o.priceDelta === wanted.priceDelta) ?? named[0];
    if (!option) return null;
    taken.add(option.id);
    chosen.push({
      groupName: option.groupName,
      optionName: option.name,
      priceDelta: option.priceDelta,
    });
  }
  return { modifiers: chosen, taken };
}

async function priceLine(churchId: string, line: RequestedLine, { openOnly, shopper }: Options) {
  const valid =
    typeof line?.itemId === "string" &&
    typeof line.catalogId === "string" &&
    Number.isInteger(line.quantity) &&
    line.quantity > 0 &&
    (line.modifiers === undefined || Array.isArray(line.modifiers));
  if (!valid) return null;

  const entry = await findEntry(churchId, line, openOnly);
  if (!entry) return null;
  const choices = chosenOptions(entry, line);
  if (!choices) return null;
  const { modifiers, taken } = choices;

  const { name, translations, defaultPrice } = entry.item;
  const unitPrice = Math.max(
    0,
    modifiers.reduce((sum, m) => sum + m.priceDelta, entry.priceOverride ?? defaultPrice),
  );
  // The storefront may have shown the Spanish name; anything else is not this item's.
  const shown = [name, translate(name, translations, "ES")];
  const itemName = line.itemName && shown.includes(line.itemName) ? line.itemName : name;
  return {
    priced: {
      itemId: line.itemId,
      itemName,
      quantity: line.quantity,
      unitPrice,
      total: unitPrice * line.quantity,
      modifiers,
    },
    max: entry.maxQuantityPerOrder,
    refusal: shopper ? itemRefusal(entry, itemName, taken) : null,
  };
}

interface Options {
  openOnly: boolean;
  shopper?: boolean;
}

/**
 * Every line priced, or the message naming a line that cannot be ordered.
 * `openOnly` limits the public to catalogs that are taking orders; `shopper` also
 * holds them to sold out, limits, required choices and the catalog's dates.
 */
export async function priceLines(
  churchId: string,
  lines: RequestedLine[],
  options: Options,
): Promise<PricedLine[] | { error: string }> {
  const results = await Promise.all(lines.map((line) => priceLine(churchId, line, options)));
  const found = results.filter((result) => result !== null);
  if (found.length < results.length) {
    return { error: unavailable(lines[results.indexOf(null)] as RequestedLine) };
  }
  const refusal =
    found.find((result) => result.refusal)?.refusal ??
    (options.shopper ? maxRefusal(found.map((r) => ({ ...r.priced, max: r.max }))) : null);
  return refusal ? { error: refusal } : found.map((result) => result.priced);
}
