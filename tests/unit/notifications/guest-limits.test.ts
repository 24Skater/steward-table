import { mayMessageGuest } from "@/lib/notifications/guest-limits";
import { describe, expect, it, vi } from "vitest";

const count = vi.hoisted(() => vi.fn().mockRejectedValue(new Error("database is down")));
vi.mock("@/lib/db", () => ({ db: { verificationToken: { deleteMany: count } } }));

describe("when messages cannot be counted", () => {
  it("guests are still written to", async () => {
    const log = vi.spyOn(console, "error").mockImplementationOnce(() => {});
    await expect(mayMessageGuest(new Headers(), "c", { email: "a@b.org" })).resolves.toBe(true);
    expect(count).toHaveBeenCalled();
    log.mockRestore();
  });
});
