import { reasonFor } from "@/lib/save";

/** Asks for many orders to change, and returns a sentence for each one that did not. */
export async function changeStatuses(orderIds: string[], targetStatus: string): Promise<string[]> {
  try {
    const res = await fetch("/api/orders/bulk-status", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ orderIds, targetStatus }),
    });
    const data = (await res.json()) as { failures?: string[]; error?: string };
    if (res.ok) return data.failures ?? [];
    return [`Nothing was changed. ${reasonFor(res.status, data.error)}`];
  } catch {
    return ["No answer from the server. Reload the page and check before trying again."];
  }
}
