import { OrderCustomer } from "@/components/orders/order-detail";
import type { OrderContact } from "@/lib/orders/order-contact";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({ useRouter: () => ({}) }));

const ana = { name: "Ana", email: "ana@example.org", phone: "(555) 010-0001" };
const shown = (contact: OrderContact) =>
  renderToStaticMarkup(createElement(OrderCustomer, { customer: ana, contact }));

it("puts the name typed for the order first, and the matched customer below it", () => {
  const card = shown({ contactName: "Sam", contactPhone: "555 010 0002" });

  expect(card).toMatch(/^<div[^>]*><p[^>]*>Sam</);
  expect(card.indexOf("555 010 0002")).toBeGreaterThan(0);
  expect(card.indexOf("Sam")).toBeLessThan(card.indexOf("Customer record: Ana"));
  expect(card.indexOf("555 010 0002")).toBeLessThan(card.indexOf("Customer record: Ana"));
  expect(card).toContain("Customer record: Ana, (555) 010-0001, ana@example.org");
});

it("shows a customer once when the order was typed the same, or nothing was", () => {
  const same = {
    contactName: "Ana",
    contactEmail: "Ana@Example.org",
    contactPhone: "555 010 0001",
  };

  expect(shown(same)).not.toContain("Customer record");
  expect(shown({ ...same, contactEmail: "sam@example.org" })).toContain("Customer record");
  expect(shown({})).not.toContain("Customer record");
  expect(shown({})).toContain("ana@example.org");
});
