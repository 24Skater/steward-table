/**
 * Prices order lines from the database. A request says what was chosen; it
 * never says what that costs.
 */

import { db } from "@/lib/db";
import { translate } from "@/lib/i18n/translate";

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
      item: {
        select: {
          name: true,
          translations: true,
          defaultPrice: true,
          modifierGroups: {
            where: { deletedAt: null, group: { churchId, deletedAt: null } },
            select: {
              group: {
                select: {
                  name: true,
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
function chosenOptions(entry: MenuEntry, line: RequestedLine): PricedLine["modifiers"] | null {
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
  return chosen;
}

async function priceLine(
  churchId: string,
  line: RequestedLine,
  openOnly: boolean,
): Promise<PricedLine | null> {
  const valid =
    typeof line?.itemId === "string" &&
    typeof line.catalogId === "string" &&
    Number.isInteger(line.quantity) &&
    line.quantity > 0 &&
    (line.modifiers === undefined || Array.isArray(line.modifiers));
  if (!valid) return null;

  const entry = await findEntry(churchId, line, openOnly);
  if (!entry) return null;
  const modifiers = chosenOptions(entry, line);
  if (!modifiers) return null;

  const { name, translations, defaultPrice } = entry.item;
  const unitPrice = Math.max(
    0,
    modifiers.reduce((sum, m) => sum + m.priceDelta, entry.priceOverride ?? defaultPrice),
  );
  // The storefront may have shown the Spanish name; anything else is not this item's.
  const shown = [name, translate(name, translations, "ES")];
  return {
    itemId: line.itemId,
    itemName: line.itemName && shown.includes(line.itemName) ? line.itemName : name,
    quantity: line.quantity,
    unitPrice,
    total: unitPrice * line.quantity,
    modifiers,
  };
}

/**
 * Every line priced, or the message naming a line that is not on this church's menu.
 * `openOnly` limits the public to catalogs that are taking orders.
 */
export async function priceLines(
  churchId: string,
  lines: RequestedLine[],
  { openOnly }: { openOnly: boolean },
): Promise<PricedLine[] | { error: string }> {
  const priced = await Promise.all(lines.map((line) => priceLine(churchId, line, openOnly)));
  const missing = priced.indexOf(null);
  return missing === -1
    ? (priced as PricedLine[])
    : { error: unavailable(lines[missing] as RequestedLine) };
}
