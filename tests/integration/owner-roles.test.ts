import { PATCH as staffPatch } from "@/app/api/settings/staff/route";
import { PATCH as change, DELETE as remove } from "@/app/api/team/members/[membershipId]/route";
import type { Role } from "@prisma/client";
import { NextRequest } from "next/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  type Church,
  cleanUp,
  makeChurch,
  makeUser,
  params,
  raw,
  sessionFor,
} from "./two-churches";

const mocks = vi.hoisted(() => ({ sessions: new Map<string, unknown>() }));
// Who is asking travels with the request, so that two people can ask at once.
vi.mock("@/lib/auth", async () => {
  const { asking } = await import("./who");
  return { auth: async () => mocks.sessions.get(asking.getStore() ?? "") ?? null };
});

describe.skipIf(!process.env.DATABASE_URL)("the owner role", () => {
  let church: Church;
  let as: typeof import("./who").asking;

  beforeAll(async () => {
    as = (await import("./who")).asking;
    church = await makeChurch();
  });
  afterAll(cleanUp);

  async function member(...roles: Role[]) {
    const user = await makeUser("member");
    const row = await raw.membership.create({
      data: { userId: user.id, churchId: church.churchId, roles },
    });
    mocks.sessions.set(row.id, await sessionFor(user.id));
    return row.id;
  }
  /** Leaves these as the church's only owners. */
  const onlyOwners = (...ids: string[]) =>
    raw.membership.updateMany({
      where: { churchId: church.churchId, id: { notIn: ids }, roles: { has: "OWNER" } },
      data: { status: "REMOVED" },
    });

  const send = (method: string, body?: unknown) =>
    new NextRequest("http://localhost:3000/x", {
      method,
      body: body ? JSON.stringify(body) : undefined,
    });
  const setRoles = (actor: string, target: string, roles: unknown) =>
    as.run(actor, () => change(send("PATCH", { roles }), params({ membershipId: target })));
  const removeMember = (actor: string, target: string) =>
    as.run(actor, () => remove(send("DELETE"), params({ membershipId: target })));
  const settings = (actor: string, body: unknown) =>
    as.run(actor, () => staffPatch(send("PATCH", body)));

  const roles = async (id: string) =>
    (await raw.membership.findUniqueOrThrow({ where: { id } })).roles;
  const activeOwners = () =>
    raw.membership.count({
      where: { churchId: church.churchId, status: "ACTIVE", roles: { has: "OWNER" } },
    });

  it("is not an administrator's to give, to others or themselves", async () => {
    await member("OWNER");
    const admin = await member("ADMIN");
    const staff = await member("STAFF");

    expect((await setRoles(admin, staff, ["OWNER"])).status).toBe(403);
    expect((await setRoles(admin, admin, ["ADMIN", "OWNER"])).status).toBe(403);
    expect((await settings(admin, { membershipId: admin, roles: ["OWNER"] })).status).toBe(403);

    expect(await roles(staff)).toEqual(["STAFF"]);
    expect(await roles(admin)).toEqual(["ADMIN"]);
  });

  it("is not an administrator's to take away, suspend or remove", async () => {
    const owner = await member("OWNER");
    const admin = await member("ADMIN");

    expect((await setRoles(admin, owner, ["STAFF"])).status).toBe(403);
    expect((await removeMember(admin, owner)).status).toBe(403);
    expect((await settings(admin, { membershipId: owner, status: "SUSPENDED" })).status).toBe(403);

    expect(await roles(owner)).toEqual(["OWNER"]);
  });

  it.each([
    ["demote", (a: string, b: string) => setRoles(a, b, ["STAFF"])],
    ["remove", removeMember],
    ["suspend", (a: string, b: string) => settings(a, { membershipId: b, status: "SUSPENDED" })],
  ])("does not let an admin %s somebody who became an owner meanwhile", async (_how, act) => {
    await member("OWNER");
    const admin = await member("ADMIN");
    const promoted = await member("STAFF");
    let answer: Promise<Response> | undefined;

    // An owner's change holds the church while the admin's request arrives.
    await raw.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT id FROM churches WHERE id = ${church.churchId} FOR NO KEY UPDATE`;
        answer = act(admin, promoted);
        await vi.waitFor(
          async () => {
            const waiting = await raw.$queryRaw<unknown[]>`
              SELECT 1 FROM pg_stat_activity
              WHERE wait_event_type = 'Lock' AND query LIKE '%FOR NO KEY UPDATE%'`;
            expect(waiting.length).toBeGreaterThan(0);
          },
          { timeout: 10_000, interval: 25 },
        );
        await tx.membership.update({ where: { id: promoted }, data: { roles: ["OWNER"] } });
      },
      { timeout: 30_000 },
    );

    expect((await answer)?.status).toBe(403);
    const after = await raw.membership.findUniqueOrThrow({ where: { id: promoted } });
    expect([after.roles, after.status]).toEqual([["OWNER"], "ACTIVE"]);
  });

  it("can be given and taken away by an owner", async () => {
    const owner = await member("OWNER");
    const staff = await member("STAFF");

    expect((await setRoles(owner, staff, ["OWNER"])).status).toBe(200);
    expect((await setRoles(owner, staff, ["ADMIN"])).status).toBe(200);
  });

  it("stays with at least one person", async () => {
    const owner = await member("OWNER");
    await onlyOwners(owner);

    expect((await setRoles(owner, owner, ["ADMIN"])).status).toBe(422);
    expect((await removeMember(owner, owner)).status).toBe(422);
    expect(await activeOwners()).toBe(1);
  });

  it("can be taken from a suspended owner when another is active", async () => {
    const owner = await member("OWNER");
    const away = await member("OWNER");
    await onlyOwners(owner, away);
    await raw.membership.update({ where: { id: away }, data: { status: "SUSPENDED" } });

    expect((await setRoles(owner, away, ["STAFF"])).status).toBe(200);
  });

  it.each([
    ["demote", (a: string, b: string) => setRoles(a, b, ["STAFF"])],
    ["remove", removeMember],
  ])(
    "keeps an owner when two try to %s each other at once",
    async (_how, act) => {
      for (let i = 0; i < 4; i++) {
        const first = await member("OWNER");
        const second = await member("OWNER");
        await onlyOwners(first, second);

        await Promise.all([act(first, second), act(second, first)]);

        expect(await activeOwners()).toBe(1);
      }
    },
    60_000,
  );

  it("answers 400 to roles that are not a list", async () => {
    const owner = await member("OWNER");
    const staff = await member("STAFF");

    const res = await settings(owner, { membershipId: staff, roles: { set: ["OWNER"] } });

    expect(res.status).toBe(400);
  });
});
