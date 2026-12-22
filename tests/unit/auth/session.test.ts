import { describe, expect, it, vi } from "vitest";

const findMany = vi.hoisted(() => vi.fn(async () => []));
vi.mock("@/lib/db", () => ({ db: { membership: { findMany } } }));

import { authConfig } from "@/lib/auth/config";

describe("session memberships", () => {
  // "The first active membership" decides which church a person sees and which
  // one is checked, so two reads must agree on it.
  it("come in a fixed order, oldest first", async () => {
    const session = authConfig.callbacks?.session as (args: unknown) => Promise<unknown>;

    await session({ session: { user: {} }, token: { sub: "u1" } });

    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({ orderBy: [{ createdAt: "asc" }, { id: "asc" }] }),
    );
  });
});
