/**
 * Refuses order requests that are the wrong shape or absurdly large, before
 * anything reads them: otherwise they end as an empty 500.
 */

import { z } from "zod";

export const MAX_QUANTITY = 1000;
export const MAX_LINES = 100;
export const MAX_TEXT = 200;
export const MAX_NOTES = 2000;
const MAX_TIP_CENTS = 1_000_000;
const MAX_DATE_DISTANCE_MS = 2 * 365 * 24 * 60 * 60 * 1000;

const text = z.string().max(MAX_TEXT);
const optionalText = text.nullish();
const nearToday = (value: string) =>
  value === "" || Math.abs(Date.parse(value) - Date.now()) <= MAX_DATE_DISTANCE_MS;

const orderShape = z.object({
  churchSlug: optionalText,
  customerName: optionalText,
  volunteerName: optionalText,
  clientRequestId: optionalText,
  phone: optionalText,
  email: z.string().max(320).nullish(),
  notes: z.string().max(MAX_NOTES).nullish(),
  zoneId: optionalText,
  scheduledFor: z.string().refine(nearToday).nullish(),
  tip: z.number().min(0).max(MAX_TIP_CENTS).nullish(),
  fulfillment: z.enum(["PICKUP", "DELIVERY", "DINE_IN"]).nullish(),
  expectedTotal: z.number().int().min(0).nullish(),
  deliveryAddress: z
    .object({ line1: text, city: text, region: text, postalCode: text, country: text })
    .nullish(),
  items: z
    .array(
      z.object({
        itemId: text,
        catalogId: text,
        itemName: optionalText,
        quantity: z.number().int().min(1).max(MAX_QUANTITY),
        modifiers: z
          .array(z.object({ optionName: text, groupName: optionalText }))
          .max(MAX_LINES)
          .nullish(),
      }),
    )
    .max(MAX_LINES)
    .nullish(),
});

const FIELD_NAMES: Record<string, string> = {
  items: "items and quantities",
  tip: "tip",
  fulfillment: "pickup or delivery choice",
  scheduledFor: "date and time",
  deliveryAddress: "delivery address",
  notes: "notes",
};

/** What to tell the customer, or null when the request is usable. */
export function orderInputError(body: unknown): string | null {
  const result = orderShape.safeParse(body);
  if (result.success) return null;
  const field = String(result.error.issues[0]?.path[0]);
  return `Check the ${FIELD_NAMES[field] ?? "name and contact details"} and try again.`;
}
