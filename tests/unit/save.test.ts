import { save } from "@/lib/save";
import { afterEach, expect, it, vi } from "vitest";

afterEach(() => vi.unstubAllGlobals());

const answer = (status: number, body?: unknown) =>
  vi.stubGlobal("fetch", async () => new Response(body ? JSON.stringify(body) : null, { status }));
const said = () => save("Could not do it.", fetch("/api/x", { method: "POST" }));

it("says nothing when the change was saved", async () => {
  answer(200, { success: true });
  expect(await said()).toBeNull();
});

it.each([
  [401, { error: "Unauthenticated" }, "You are signed out. Sign in again."],
  [
    402,
    { error: "subscription_required" },
    "Your church's account is read-only or has no access to Table.",
  ],
  [403, { error: "Forbidden" }, "You do not have permission to do this."],
  [
    422,
    { error: "Invalid order transition: READY -> READY" },
    "It has already changed. Reload the page.",
  ],
  [
    422,
    { error: "User is not an active DRIVER member of this church" },
    "User is not an active DRIVER member of this church.",
  ],
  [500, { error: "Internal server error" }, "Something went wrong on the server. Try again."],
  [400, undefined, "Something went wrong on the server. Try again."],
])("turns a %i into plain words", async (status, body, reason) => {
  answer(status, body);
  expect(await said()).toBe(`Could not do it. ${reason}`);
});

it("says so when there is no answer", async () => {
  vi.stubGlobal("fetch", async () => {
    throw new TypeError("Failed to fetch");
  });
  expect(await said()).toBe(
    "Could not do it. No answer from the server. Check your connection and try again.",
  );
});
