import { NotificationIcon } from "@/components/layout/notification-bell";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it } from "vitest";

const icon = (type: string) => renderToStaticMarkup(createElement(NotificationIcon, { type }));

it("does not tick off a failed refund as if it went well", () => {
  expect(icon("refund_failed")).toContain("text-red-400");
  expect(icon("refund_failed")).not.toContain("text-emerald");
});
