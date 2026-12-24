"use client";

import { useCart } from "@/hooks/use-cart";
import { useEffect } from "react";

/** The cart lives in the browser, so only the browser can empty it after a card payment. */
export function PaidOrderRedirect({ href }: { href: string }) {
  const { clearCart } = useCart();

  // biome-ignore lint/correctness/useExhaustiveDependencies: once per order; clearCart is new on every render
  useEffect(() => {
    clearCart();
    // A full load, as at checkout: in-app navigation after emptying the cart was sometimes dropped.
    window.location.replace(href);
  }, [href]);

  return (
    <p className="py-24 text-center text-slate-500">
      <a href={href} className="underline underline-offset-2">
        View your order
      </a>
    </p>
  );
}
