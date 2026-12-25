import { TypedContact } from "@/components/orders/order-detail";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";

vi.mock("next/navigation", () => ({ useRouter: () => ({}) }));

const ana = { name: "Ana", email: "ana@example.org", phone: "(555) 010-0001" };
const shown = (contactPhone: string) =>
  renderToStaticMarkup(createElement(TypedContact, { customer: ana, contact: { contactPhone } }));

it("shows staff the number typed for the order when it is not the stored one", () => {
  expect(shown("555 010 0002")).toContain("555 010 0002");
  expect(shown("555 010 0001")).toBe("");
});
