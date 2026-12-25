# Multi-tenancy

One StewardTable database can hold many churches. This file is the developer
reference for how that is enforced here, and for the two configuration knobs a
self-hosted install may want.

Everything below works standalone. Nothing in this repository requires a Steward
account, a Steward server, or anything Steward hosts.

## The guard

`lib/db.ts` wraps Prisma. On a model that holds a church's data it **throws** on
a read that names no `churchId`, and on a create that supplies none.

```
[Tenancy] Unscoped read on Order — add churchId to where, or pass
_bypassTenancyCheck: true for system-level ops.
```

That is the whole design: forgetting is a loud error rather than a query that
quietly returns every church's rows. Three sets in that file classify every
model — tenanted, parent-scoped, and global — and
`tests/unit/tenancy/model-classification.test.ts` reads Prisma's DMMF and fails
the build if a model is in none of them. A model added next year is a model
nobody remembers to classify; that test is what stops it from silently becoming
an unguarded one.

### The bypass audit

`_bypassTenancyCheck: true` is the escape hatch. There are 187 of them, and an
escape hatch nobody reviews stops being an escape hatch and becomes the default.

`scripts/ci/check-tenancy-bypasses.mjs` runs in CI and fails on a bypass that is
on a tenanted model, has no `churchId` anywhere in the enclosing query, and
carries no comment explaining why. It finds the enclosing call by brace-matching
rather than a line window, because a long `select` routinely puts the `where`
twenty lines above the bypass.

Nine sites needed justifying when it was written. All nine turned out to be the
same safe shape — a row fetched scoped by `churchId`, then mutated by the primary
key that fetch had just proven — plus unguessable invitation tokens and Stripe
webhooks, which have no session to scope by. Each now says so.

## Hostnames

No production domain appears in source. Every host, storefront URL and default
email sender derives from `PLATFORM_ROOT_DOMAIN` through
`lib/platform-domain.ts`:

| Value                              | Derived from                             |
| ---------------------------------- | ---------------------------------------- |
| `table.<root>`                     | `appHost()` — the admin app              |
| `<slug>.table.<root>`              | `tenantHost(slug)` — a church storefront |
| `orders@table.<root>`              | `defaultSenderAddress("orders")`         |
| slug resolution from a Host header | `extractTenantSlug(host)`                |

In local development the root is `localhost:3000`, the app host collapses to the
bare root, and storefronts fall back to the path-prefixed route the middleware
rewrites to. `APP_URL` still overrides the base URL for preview deployments and
tunnels.

These are read when the server runs, not when the app is built, so one published
image serves any installation. A client component cannot read them: its server
parent passes the value down as a prop. The older `NEXT_PUBLIC_` names work as a
fallback.

Add new derivations to `lib/platform-domain.ts`. Do not reach for the
environment variable directly, and do not reintroduce a literal domain.
`scripts/ci/check-platform-boundaries.sh` enforces both.

## A host for each church

By default one installation has one address, and each church's storefront is a
path on it. If you host many churches behind one proxy, each can have a hostname
of its own instead:

```sh
PLATFORM_CHURCH_HOST="{slug}-table.example.org"
NEXTAUTH_URL=            # leave unset
AUTH_TRUST_HOST="true"
```

Everything for a church is then on `https://{slug}-table.example.org`: the
storefront at `/{slug}`, the staff app and its sign-in, invitations, volunteer
links, the Stripe return and the webhook (`/api/webhooks/stripe`; Settings shows
the full address to copy into Stripe). Each host serves only its own church:

- another church's storefront, order, volunteer link or invitation is not found;
- a session carries only the memberships of the host's church, and someone who
  is not on its team is told so;
- a host that names no church is not found, except for `/api/internal`,
  `/api/cron` and `/api/webhooks`, whose callers prove who they are;
- churches are not created from a host, so onboarding is off; create them with
  `POST /api/internal/provision`.

That call makes its `ownerEmail` the new church's owner, with no password. The
owner signs in at the church's address with an emailed link, or with a single
sign-on that has verified the address. Calling it again for a church with no
active owner adds one.

An account that already has the address is used only if nobody can sign in to it
without having proved the address. One with a password, a sign-in that did not
verify this address, or one that was removed, gives the address up to a new
account. If that would lock somebody out of a church they belong to, suspended
memberships included, the call answers `409` with `owner_account_conflict`
instead, changes nothing, and logs the account's user id. Then:

1. Ask the owner, at that address, whether the account is theirs.
2. If it is, move their churches to a new account. Keeping the old one would let
   a session opened with its password own the new church too.

   ```sql
   BEGIN;
   UPDATE users SET email = NULL WHERE id = '<user id>';
   DELETE FROM accounts WHERE "userId" = '<user id>';
   COMMIT;
   ```

   Send the provisioning request again, which makes the new account. Then:

   ```sql
   BEGIN;
   DELETE FROM memberships WHERE "userId" = '<user id>' AND "churchId" IN
     (SELECT "churchId" FROM memberships WHERE "userId" =
       (SELECT id FROM users WHERE email = '<owner address, lower case>'));
   UPDATE memberships SET "userId" =
     (SELECT id FROM users WHERE email = '<owner address, lower case>')
     WHERE "userId" = '<user id>';
   COMMIT;
   ```

   They sign in with an emailed link or single sign-on. Assigned deliveries and
   history stay on the old account.
3. If it is not, take the address off it:

   ```sql
   BEGIN;
   UPDATE users SET email = NULL WHERE id = '<user id>';
   DELETE FROM accounts WHERE "userId" = '<user id>';
   COMMIT;
   ```

   That account can no longer sign in at all. Invite the person again at their
   own address, send the provisioning request again, and provision again any
   church they owned.

Links are built from the church's stored address, never from the request. The
proxy must pass the `Host` header through and overwrite `X-Forwarded-Host` and
`X-Forwarded-Proto`: sign-in links are written from them. A request whose
forwarded host differs from `Host`, or whose forwarded scheme is not `http` or
`https`, is not found. The proxy must send exactly one scheme: with a list such
as `https, http` the whole site is not found and the Stripe webhook fails.

Without `PLATFORM_CHURCH_HOST`, set `NEXTAUTH_URL`. In production, sign-in links
are not emailed without it (or `AUTH_URL`), because they would follow the
request's headers and a forged one could point them at another site.

Register your identity provider's sign-in callback for every host
(`https://*.example.org/auth/callback/auth0`, where the provider allows a
wildcard). Google allows none, so Google sign-in is not offered on these hosts,
even with its credentials set. Someone who used it signs in with the emailed
link instead, which needs `RESEND_API_KEY`, or with single sign-on under the
same verified address.

## Optional: hosted entitlements

If you run this app as part of a hosted Steward subscription, it can ask a
console what each organization is allowed to do. `lib/platform/client.ts`
fetches a short-lived signed token and verifies it **offline** against a cached
JWKS, so the check costs no network call on the request path.

**This is off unless you turn it on.** With `PLATFORM_CONSOLE_URL` or
`PLATFORM_SERVICE_TOKEN` unset there is no client, every check passes, and the
app behaves exactly as it did before any of this existed. There are tests
asserting that. Enforcement is opt-in by deployment, and a self-hosted church
should never need it.

When it *is* configured:

| State                 | Dashboard                                  |
| --------------------- | ------------------------------------------ |
| `ACTIVE` / `GRACE`    | Full access                                |
| `READ_ONLY`           | Reads and exports; writes get 402          |
| `REVOKED`             | Redirected to `/billing/required`          |
| absent (not bought)   | Redirected to `/billing/required`          |

Two behaviours that look like leniency and are deliberate. **The storefront is
never gated** — cutting off a church's customers mid-order punishes the wrong
people. And **an unverifiable request is allowed, not refused**: if the client
cannot reach the console and has no cached answer, the request goes through and
the reason is logged, because refusing would lock out a church whose first
request of the day happened to land during an outage.
