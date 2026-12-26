import { db } from "@/lib/db";
import { contactFor, contactOf } from "@/lib/orders/order-contact";
import type { SideEffect } from "@/lib/orders/transitions";
import { sendSms, smsOrderConfirmation, smsOrderReady, smsOutForDelivery } from "@/lib/sms";
import type { Prisma } from "@prisma/client";

export interface OrderWithCustomer {
  id: string;
  number: number;
  fulfillment: string;
  churchId: string;
  church: { name: string };
  payments?: { metadata: Prisma.JsonValue }[];
  customer: {
    name: string;
    phone: string | null;
    smsOptIn: boolean;
  };
}

async function fetchOrderWithCustomer(orderId: string): Promise<OrderWithCustomer | null> {
  return db.order.findUnique({
    where: { id: orderId },
    select: {
      id: true,
      number: true,
      fulfillment: true,
      churchId: true,
      church: { select: { name: true } },
      payments: { select: { metadata: true } },
      customer: { select: { name: true, phone: true, smsOptIn: true } },
    },
    // @ts-expect-error — bypass tenancy for notification reads
    _bypassTenancyCheck: true,
  }) as Promise<OrderWithCustomer | null>;
}

export async function handleSmsEffect(
  effect: SideEffect,
  order?: OrderWithCustomer,
): Promise<void> {
  const resolved = order ?? (await fetchOrderWithCustomer(effect.orderId));
  if (!resolved) return;

  const { customer, number, fulfillment, churchId, church } = resolved;

  // To the number typed for this order. Consent stored for another number is not for it.
  const to = contactFor(customer, resolved.payments).phone;
  const digits = (phone: string | null) => phone?.replace(/\D/g, "");
  const consented = customer.smsOptIn && digits(to) === digits(customer.phone);
  // "call me" is no number, whoever agreed to texts.
  if (!to || !/\d/.test(to) || !(contactOf(resolved.payments).smsOptIn || consented)) return;

  let body: string;

  switch (effect.kind) {
    case "sms.order_confirmation":
      body = smsOrderConfirmation(number, church.name);
      break;

    case "sms.order_ready":
    case "sms.order_pickup_ready":
      body = smsOrderReady(number, fulfillment === "DELIVERY" ? "DELIVERY" : "PICKUP");
      break;

    case "sms.order_out_for_delivery":
      body = smsOutForDelivery(number);
      break;

    default:
      // Not an SMS effect — nothing to do
      return;
  }

  // SMS sending is best-effort — never throw, never block order flow
  await sendSms(to, body, churchId).catch(() => undefined);
}
