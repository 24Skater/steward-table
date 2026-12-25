import { POST as accept } from "@/app/api/invite/[token]/accept/route";
import { POST as invite } from "@/app/api/team/invitations/route";
import type { Role } from "@prisma/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import {
  type Church,
  cleanUp,
  makeChurch,
  makeUser,
  params,
  post,
  raw,
  sessionFor,
} from "./two-churches";

const mocks = vi.hoisted(() => ({
  session: null as unknown,
  meanwhile: null as null | (() => Promise<unknown>),
}));
vi.mock("@/lib/auth", () => ({ auth: async () => mocks.session }));
// Runs after the route has read the invitation and before it uses it.
vi.mock("@/lib/platform/church-access", async (original) => ({
  ...(await original<typeof import("@/lib/platform/church-access")>()),
  refusalFor: async () => {
    await mocks.meanwhile?.();
    return null;
  },
}));

describe.skipIf(!process.env.DATABASE_URL)("invitations", () => {
  let church: Church;
  let ownerId: string;
  let n = 0;

  beforeAll(async () => {
    church = await makeChurch();
    ownerId = (await makeUser("owner")).id;
    await raw.membership.create({
      data: { userId: ownerId, churchId: church.churchId, roles: ["OWNER"] },
    });
  });
  afterAll(cleanUp);

  async function invitationFor(email: string, role: Role = "STAFF", status = "PENDING") {
    const token = `tok-${church.slug}-${++n}`;
    await raw.invitation.create({
      data: {
        churchId: church.churchId,
        email,
        role,
        token,
        status: status as "PENDING",
        sentById: ownerId,
        expiresAt: new Date(Date.now() + 60_000),
      },
    });
    return token;
  }

  async function acceptAs(userId: string, token: string) {
    mocks.session = await sessionFor(userId);
    return accept(post(`/api/invite/${token}/accept`), params({ token }));
  }

  const membershipOf = (userId: string) =>
    raw.membership.findUnique({
      where: { userId_churchId: { userId, churchId: church.churchId } },
    });

  it("lets the invited person in, ignoring the case of the address", async () => {
    const user = await makeUser("invited");
    const token = await invitationFor((user.email ?? "").toUpperCase());

    expect((await acceptAs(user.id, token)).status).toBe(200);
    expect(await membershipOf(user.id)).toMatchObject({ roles: ["STAFF"], status: "ACTIVE" });
  });

  it("sends a church thirty invitations an hour, and then no more", async () => {
    const busy = await makeChurch();
    const owner = await makeUser("busy-owner");
    await raw.membership.create({
      data: { userId: owner.id, churchId: busy.churchId, roles: ["OWNER"] },
    });
    mocks.session = await sessionFor(owner.id);
    // As many as the hour allows less one, as the limiter writes them.
    await raw.verificationToken.createMany({
      data: Array.from({ length: 29 }, (_, i) => ({
        identifier: `limit:invites:${busy.churchId}`,
        token: `${busy.slug}-${i}`,
        expires: new Date(Date.now() + 60_000),
      })),
    });
    const send = (email: string) => invite(post("/api/team/invitations", { email, role: "STAFF" }));

    expect((await send("last@example.org")).status).toBe(201);
    const refused = await send("over@example.org");
    expect(refused.status).toBe(429);
    expect((await refused.json()).error).toContain("Try again in an hour");
    expect(await raw.invitation.count({ where: { churchId: busy.churchId } })).toBe(1);
  });

  it.each(["REVOKED", "EXPIRED"])("refuses a %s invitation", async (status) => {
    const user = await makeUser("late");
    const token = await invitationFor(user.email ?? "", "STAFF", status);

    expect((await acceptAs(user.id, token)).status).toBe(410);
    expect(await membershipOf(user.id)).toBeNull();
  });

  it("refuses somebody the invitation was not sent to", async () => {
    const other = await makeUser("other");
    const token = await invitationFor("someone@example.org");

    expect((await acceptAs(other.id, token)).status).toBe(403);
    expect(await membershipOf(other.id)).toBeNull();
  });

  it("is used once when accepted twice at the same moment", async () => {
    const user = await makeUser("double");
    const token = await invitationFor(user.email ?? "");
    mocks.session = await sessionFor(user.id);

    const results = await Promise.all(
      Array.from({ length: 6 }, () =>
        accept(post(`/api/invite/${token}/accept`), params({ token })),
      ),
    );

    expect(results.map((res) => res.status).sort()).toEqual([200, 409, 409, 409, 409, 409]);
  });

  it.each(["SUSPENDED", "REMOVED"] as const)(
    "restores a %s member who is invited again, with the new role",
    async (status) => {
      const user = await makeUser("returning");
      await raw.membership.create({
        data: { userId: user.id, churchId: church.churchId, roles: ["ADMIN"], status },
      });
      mocks.session = await sessionFor(ownerId);
      const created = await invite(
        post("/api/team/invitations", { email: user.email, role: "COOK" }),
      );
      expect(created.status).toBe(201);
      const row = await raw.invitation.findFirstOrThrow({ where: { email: user.email ?? "" } });

      expect((await acceptAs(user.id, row.token)).status).toBe(200);
      expect(await membershipOf(user.id)).toMatchObject({ roles: ["COOK"], status: "ACTIVE" });
    },
  );

  it("does not restore somebody from an invitation sent before they were removed", async () => {
    const user = await makeUser("removed-since");
    const token = await invitationFor(user.email ?? "");
    await raw.membership.create({
      data: { userId: user.id, churchId: church.churchId, roles: ["STAFF"], status: "REMOVED" },
    });

    expect((await acceptAs(user.id, token)).status).toBe(410);
    expect(await membershipOf(user.id)).toMatchObject({ status: "REMOVED" });
  });

  it("leaves an active member's role alone and says where to change it", async () => {
    const user = await makeUser("active");
    await raw.membership.create({
      data: { userId: user.id, churchId: church.churchId, roles: ["ADMIN"] },
    });
    const token = await invitationFor(user.email ?? "", "VIEWER");

    const res = await acceptAs(user.id, token);

    expect(res.status).toBe(409);
    expect((await res.json()).error).toContain("Team page");
    expect(await membershipOf(user.id)).toMatchObject({ roles: ["ADMIN"] });
  });

  it("gives the inviter the link when no email can be sent", async () => {
    mocks.session = await sessionFor(ownerId);

    const res = await invite(
      post("/api/team/invitations", { email: "no-mail@example.org", role: "VIEWER" }),
    );

    const row = await raw.invitation.findFirstOrThrow({
      where: { email: "no-mail@example.org", churchId: church.churchId },
    });
    expect((await res.json()).inviteUrl).toContain(`/invite/${row.token}`);
  });

  const expire = (token: string) =>
    raw.invitation.update({ where: { token }, data: { expiresAt: new Date(Date.now() - 1000) } });

  it("refuses a pending invitation past its date", async () => {
    const user = await makeUser("stale");
    const token = await invitationFor(user.email ?? "");
    await expire(token);

    expect((await acceptAs(user.id, token)).status).toBe(410);
    expect(await membershipOf(user.id)).toBeNull();
  });

  it("does not use an invitation that expires while being accepted", async () => {
    const user = await makeUser("expiring");
    const token = await invitationFor(user.email ?? "");
    mocks.meanwhile = () => expire(token);

    const res = await acceptAs(user.id, token);
    mocks.meanwhile = null;

    expect(res.status).toBe(409);
    expect(await membershipOf(user.id)).toBeNull();
  });

  async function inviteAs(role: Role | null, email: string, invited: Role = "VIEWER") {
    mocks.session = null;
    if (role) {
      const user = await makeUser("inviter");
      await raw.membership.create({
        data: { userId: user.id, churchId: church.churchId, roles: [role] },
      });
      mocks.session = await sessionFor(user.id);
    }
    return invite(post("/api/team/invitations", { email, role: invited }));
  }

  it.each([
    [null, 401],
    ["VIEWER", 403],
    ["COOK", 403],
    ["DRIVER", 403],
    ["STAFF", 403],
    ["ADMIN", 201],
    ["OWNER", 201],
  ] as const)("answers %s inviting with %i", async (role, status) => {
    const email = `invite-by-${role?.toLowerCase()}-${church.slug}@example.org`;

    expect((await inviteAs(role, email)).status).toBe(status);
    expect(await raw.invitation.count({ where: { email } })).toBe(status === 201 ? 1 : 0);
  });

  it("never invites somebody as an owner", async () => {
    const res = await inviteAs("OWNER", `boss-${church.slug}@example.org`, "OWNER");

    expect(res.status).toBe(400);
  });

  async function formerOwner(status: "SUSPENDED" | "REMOVED") {
    const user = await makeUser("former-owner");
    await raw.membership.create({
      data: { userId: user.id, churchId: church.churchId, roles: ["OWNER"], status },
    });
    return user;
  }

  it.each(["SUSPENDED", "REMOVED"] as const)(
    "lets only an owner invite back a %s owner",
    async (status) => {
      const user = await formerOwner(status);

      const refused = await inviteAs("ADMIN", user.email ?? "");

      expect(refused.status).toBe(403);
      expect((await refused.json()).error).toContain("Only an owner");
      expect((await inviteAs("OWNER", user.email ?? "")).status).toBe(201);
    },
  );

  it.each([
    ["ADMIN", 403, "OWNER"],
    ["OWNER", 200, "VIEWER"],
  ] as const)("checks who sent a former owner's invitation: %s", async (role, status, left) => {
    const user = await formerOwner("REMOVED");
    const sender = await makeUser("sender");
    await raw.membership.create({
      data: { userId: sender.id, churchId: church.churchId, roles: [role] },
    });
    // Sent after the removal, as an address the lookup at invite time missed would be.
    const token = await invitationFor(user.email ?? "", "VIEWER");
    await raw.invitation.update({ where: { token }, data: { sentById: sender.id } });

    expect((await acceptAs(user.id, token)).status).toBe(status);
    expect(await membershipOf(user.id)).toMatchObject({ roles: [left] });
  });
});
