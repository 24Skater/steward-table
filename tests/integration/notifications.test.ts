import { GET, PATCH } from "@/app/api/notifications/route";
import type { Role } from "@prisma/client";
import { NextRequest } from "next/server";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { type Church, cleanUp, makeChurch, makeUser, raw, sessionFor } from "./two-churches";

const mocks = vi.hoisted(() => ({ session: null as unknown }));
vi.mock("@/lib/auth", () => ({ auth: async () => mocks.session }));

let church: Church;
const people: Record<string, string> = {};

beforeAll(async () => {
  church = await makeChurch();
  for (const [name, role] of [
    ["admin", "ADMIN"],
    ["staff", "STAFF"],
    ["cook", "COOK"],
  ] as [string, Role][]) {
    const user = await makeUser(name);
    const { churchId } = church;
    await raw.membership.create({
      data: { userId: user.id, churchId, roles: [role], status: "ACTIVE" },
    });
    people[name] = user.id;
  }
});
afterAll(cleanUp);

async function as(name: string) {
  mocks.session = await sessionFor(people[name] as string);
}

async function list(name: string) {
  await as(name);
  const body = await (await GET()).json();
  return body as { unread: number; notifications: { type: string; readAt: string | null }[] };
}

async function mark(name: string, body: unknown) {
  await as(name);
  const url = "http://localhost:3000/api/notifications";
  return PATCH(new NextRequest(url, { method: "PATCH", body: JSON.stringify(body) }));
}

const notice = (type: string, userId?: string) =>
  raw.notification.create({
    data: { churchId: church.churchId, type, body: type, userId },
  });

it("tells only those who can refund about a failed refund", async () => {
  await notice("refund_failed");
  const types = async (name: string) => (await list(name)).notifications.map((n) => n.type);
  expect(await types("cook")).not.toContain("refund_failed");
  expect(await types("staff")).toContain("refund_failed");
  expect(await types("admin")).toContain("refund_failed");
});

it("tells only administrators that Stripe refuses the key", async () => {
  await notice("stripe_key_refused");
  const types = async (name: string) => (await list(name)).notifications.map((n) => n.type);
  expect(await types("cook")).not.toContain("stripe_key_refused");
  expect(await types("staff")).not.toContain("stripe_key_refused");
  expect(await types("admin")).toContain("stripe_key_refused");
});

it("marks read for the person who read it, not for everybody", async () => {
  const low = await notice("low_stock");
  expect((await mark("staff", { all: true })).status).toBe(200);
  await mark("staff", { all: true });
  expect((await list("staff")).unread).toBe(0);
  expect((await list("admin")).unread).toBeGreaterThan(0);
  // A cook's "Mark all read" leaves the refund notice, which they never saw.
  await mark("cook", { all: true });
  expect((await list("admin")).unread).toBeGreaterThan(0);

  await mark("admin", { id: low.id });
  const seen = (await list("admin")).notifications.find((n) => n.type === "low_stock");
  expect(seen?.readAt).not.toBeNull();
  expect(await raw.notificationRead.count({ where: { userId: people.cook } })).toBe(1);
});

it("lets nobody mark a notice that is not theirs to see", async () => {
  const personal = await notice("order_status", people.admin);
  const refund = await notice("refund_failed");
  await mark("staff", { id: personal.id });
  await mark("cook", { id: refund.id });
  const where = { notificationId: { in: [personal.id, refund.id] } };
  expect(await raw.notificationRead.count({ where })).toBe(0);
  expect(
    (await raw.notification.findUniqueOrThrow({ where: { id: personal.id } })).readAt,
  ).toBeNull();
});

it("still counts as read what was read before reads were kept by person", async () => {
  const old = await raw.notification.create({
    data: { churchId: church.churchId, type: "low_stock", body: "old", readAt: new Date() },
  });
  const seen = (await list("admin")).notifications as { id?: string; readAt: string | null }[];
  expect(seen.find((n) => n.id === old.id)?.readAt).toBe(old.readAt?.toISOString());
});
