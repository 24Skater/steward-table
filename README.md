<div align="center">

<img src="docs/assets/hero.svg" alt="Steward Table — order management for ministry-led food sales, from online storefront through kitchen display to delivery" width="100%">

<br><br>

<a href="https://github.com/24Skater/steward-table/actions/workflows/ci.yml"><img src="https://img.shields.io/github/actions/workflow/status/24Skater/steward-table/ci.yml?style=flat-square&label=CI&labelColor=0D1B2E&color=0E7490" alt="CI"></a>
<a href="LICENSE"><img src="https://img.shields.io/badge/license-AGPL--3.0-0E7490?style=flat-square&labelColor=0D1B2E" alt="AGPL-3.0 licence"></a>
<img src="https://img.shields.io/badge/self--hosted-yes-6B7A8D?style=flat-square&labelColor=0D1B2E" alt="Self-hosted">
<img src="https://img.shields.io/badge/multi--tenant-yes-6B7A8D?style=flat-square&labelColor=0D1B2E" alt="Multi-tenant">

<br><br>

**[Quick start](#quick-start)** &nbsp;·&nbsp;
**[What it does](#what-it-does)** &nbsp;·&nbsp;
**[Architecture](#architecture)** &nbsp;·&nbsp;
**[Status](#status)** &nbsp;·&nbsp;
**[Docs](#documentation)**

</div>

<br>

Order management for churches that sell food. A pupusa sale, a fundraiser
dinner, a coffee hour — the kind of thing that usually runs on a paper list, a
group chat, and one volunteer holding the whole picture in their head.

Steward Table gives the kitchen, the cashier and the drivers one shared view of
the same orders, and gives the customer a checkout that needs no app and no
account.

<br>

<div align="center">
  <img src="public/screenshots/storefront-menu.png" alt="The customer-facing storefront: a church's menu with item cards, prices, and a cart" width="900">
  <br>
  <sub><b>The storefront a customer sees.</b> Guest checkout — no download, no account.</sub>
</div>

<br>

---

## What it does

<table>
<tr>
<td width="33%" valign="top">

<img src="docs/assets/icons/storefront.svg" width="18" align="top"> **Storefront**

Public menu per church, guest checkout, English and Spanish on every
customer-visible string.

</td>
<td width="33%" valign="top">

<img src="docs/assets/icons/kitchen.svg" width="18" align="top"> **Kitchen display**

Real-time order cards, urgency colouring, wakelock so the tablet does not sleep
mid-rush.

</td>
<td width="33%" valign="top">

<img src="docs/assets/icons/delivery.svg" width="18" align="top"> **Delivery**

Driver assignment, zone-based routing, status the customer can follow.

</td>
</tr>
<tr>
<td width="33%" valign="top">

<img src="docs/assets/icons/orders.svg" width="18" align="top"> **Order lifecycle**

Thirteen states from `DRAFT` through `COMPLETED` and `REFUNDED`, with an
immutable audit trail.

</td>
<td width="33%" valign="top">

<img src="docs/assets/icons/payments.svg" width="18" align="top"> **Payments**

The church brings its own Stripe keys and owns its money. Stripe Connect is
opt-in, not the default.

</td>
<td width="33%" valign="top">

<img src="docs/assets/icons/inventory.svg" width="18" align="top"> **Inventory**

Finished-goods tracking that reserves on order and restocks on cancellation,
without anyone remembering to.

</td>
</tr>
</table>

<div align="center">
<table>
<tr>
<td align="center" width="50%">
<img src="public/screenshots/kitchen-display.png" alt="The kitchen display showing live order cards" width="440"><br>
<sub><b>Kitchen display</b></sub>
</td>
<td align="center" width="50%">
<img src="public/screenshots/dashboard-orders.png" alt="The admin dashboard listing orders and their states" width="440"><br>
<sub><b>Order dashboard</b></sub>
</td>
</tr>
</table>
</div>

---

## Quick start

**Requirements:** Docker and Docker Compose. Nothing else — Postgres and
S3-compatible storage come up in the stack, so it runs entirely on your own
hardware.

```bash
git clone https://github.com/24Skater/steward-table.git
cd steward-table

# Start with demo data and a login that already works
docker compose -f docker/docker-compose.yml --profile demo up -d --build

# http://localhost:3001  —  owner@gracefellowship.demo / demo1234
```

Migrations run on their own: the `migrate` service applies them and the app
waits for it before starting.

**Published images.** Pushing a version tag (`git tag -a v0.1.0 -m "Steward Table 0.1.0"` then `git push origin v0.1.0`) publishes two images, `ghcr.io/24skater/steward-table:0.1.0` and `ghcr.io/24skater/steward-table-migrate:0.1.0`. The app image does not run migrations; run the matching migrate image first, on every upgrade:

```bash
docker run --rm -e DATABASE_URL="postgresql://..." ghcr.io/24skater/steward-table-migrate:0.1.0
```

**Upgrading.**

- **The no-show sweep also cancels counter orders left half-placed**: still `DRAFT`
  after an hour, with no card page and no money taken. Its first run cancels the old
  ones, which gives their pickup times back.
- **Staff see today's reports only.** Week and month are for administrators, owners
  and viewers.
- **Quick entry now charges the zone's delivery fee**, as the storefront does. Staff
  can take it off; volunteers cannot.
- **Before upgrading, send every order waiting on an offline tablet or phone.** One
  saved offline with cash already taken would otherwise be stored with the fee added
  and shown as paid in full.
- **Sale opening and closing times are on your church's clock**, not that of the
  browser they are typed in. Times already saved keep their moment: check any sale
  still to open or close. If you call the catalog or fundraiser API yourself, a time
  without `Z` or an offset is read on your church's clock.
- **Administrators are told, at most once a day, when Stripe refuses your key.**
  Guests cannot pay by card until it is replaced in Settings.
- **A church can send 30 staff invitations an hour.**
- **Ways of paying you switched off are now refused**, not only hidden. With cash off,
  an order sent to the order API needs `paymentMethod` (`zelle`), or is refused.
- **A card payment page now closes after 40 minutes**, and an unpaid card checkout
  stops holding its pickup time soon after. Keep the server's clock right:
  with one more than 10 minutes slow, no card payment page can be opened. When Stripe refuses to open
  a page, a revoked key for one, the order is canceled and its time freed. A checkout started before upgrading can
  still be paid for a day, so its time may by then have been given to another guest.
- **Notices are read by each person on their own**, and only staff and administrators
  are told of a failed refund. This adds one table, with the usual migrations.
- **A stocktake saves only the counts you change.** A count you type replaces what is
  there, including sales made while you were counting.
- **Stock counts now move.** Earlier versions never took stock off when an order was
  placed. Now they do, and an order canceled or refunded before the kitchen started it
  gives back what it took. Once it is in the kitchen nothing goes back: correct the
  count by hand for goods that were not opened.
  Orders placed before upgrading took nothing and give nothing back, so **count your
  stock after upgrading**, leaving out what those orders still need. A count never
  goes below zero and nothing stops being sold when it gets there: mark the item as
  sold out yourself. You will get a notice when an item drops to its low stock level.
  Orders move the count of an item that is itself on a catalog; an item added on the
  Inventory page is new, and is not on one.
  Stock is taken just after an order is saved: if the server stops in between, that
  order takes nothing, so count now and then.
- **Before upgrading, check your church's time zone** in Settings. Pickup times,
  tickets, emails, reports and exports now use it; earlier versions used the server's
  clock, so a wrong zone did no harm. A church that never chose one may be set to
  Eastern or Central Time.
- **Orders already placed for a later time keep the moment they were saved with**,
  which earlier versions worked out on the server's clock. With a server on UTC, a New
  York church's "6:00 PM" now shows as 2:00 PM in summer and 1:00 PM in winter. If you
  have such orders, export all orders before upgrading: the old file's "Scheduled For"
  shows the time each guest chose when the server is on UTC. Give the kitchen that list.
- **Exports** show order times on your church's clock, not UTC.
- **Only the listed pickup times are accepted.** Orders that staff and volunteers
  enter can still go past a slot's limit.
  If you call an order API yourself, send `scheduledFor` as `2026-07-16T18:00` (your
  church's clock) or with `Z` or an offset. Other forms are now refused.
- **Set `NEXTAUTH_URL` to the app's public address.** Without it (or `AUTH_URL`),
  a production server no longer emails sign-in links: a forged request could
  point them at another site. Other ways of signing in are unaffected. This does
  not apply with `PLATFORM_CHURCH_HOST`.
- **Before upgrading, mark every collected order as picked up.** Open Orders, choose
  All, and look for orders still waiting for pickup. The no-show sweep did not work in
  earlier versions. Its first run cancels, **and refunds**, every order from the last 7
  days that is still waiting past the church's timeout (2 hours by default).
- **No-show sweep.** A scheduler calling `/api/cron/no-show-sweep` now needs
  `CRON_SECRET` set on the app, and must send `Authorization: Bearer <secret>`.
  Orders that have waited more than 7 days are left alone, because the food may well
  have been collected: the response and the log say how many were `skipped`. Close
  those by hand.
- **Paid card orders that were never confirmed.** Earlier versions could take a
  payment and leave the order unconfirmed. Those customers paid and got nothing. Find
  the orders in the database:

  ```sql
  SELECT c.name, o.number, o."createdAt", p.amount
  FROM orders o
  JOIN payments p ON p."orderId" = o.id
  JOIN churches c ON c.id = o."churchId"
  WHERE o.status = 'DRAFT' AND p.status = 'CAPTURED';
  ```

  With the bundled stack, open the database with
  `docker compose -f docker/docker-compose.yml exec postgres psql -U postgres -d steward_table`.

  For each one, first check in Stripe that the payment was not already refunded, and ask
  the customer whether they still want the order. If they do, resend its
  `checkout.session.completed` event from the Stripe dashboard, which offers this for 15
  days: the order then goes **straight to the kitchen**. Otherwise refund it in the
  Stripe dashboard, because the app cannot refund these orders.

  **If you had no webhook secret, compare successful payments in Stripe with your
  `DRAFT` orders.** The app never heard of those payments, so neither query here finds
  them.
- **Canceled orders that were charged.** A guest who canceled while paying could be
  charged and not refunded. Find them:

  ```sql
  SELECT c.slug, o.number, o."createdAt", p.amount
  FROM orders o
  JOIN payments p ON p."orderId" = o.id
  JOIN churches c ON c.id = o."churchId"
  WHERE o.status IN ('CANCELED', 'REFUNDED') AND p.status = 'CAPTURED'
    AND p.method IN ('STRIPE_CARD', 'STRIPE_OTHER');
  ```

  Check each in Stripe first. For one not yet refunded, resend its
  `checkout.session.completed` event (Stripe offers this for 15 days) and the app
  refunds it and emails the customer; after that, refund it in the Stripe dashboard.

  From now on the app refunds such a payment itself. If that fails, or the app stops
  before it is done, the no-show sweep tries again for 7 days. **Without a scheduler
  calling the sweep nothing tries again**, so run this query now and then.
- **The sweep's first run also refunds.** It refunds what is still unrefunded on card
  orders **canceled or refunded in the last 7 days**, however long ago they were placed,
  and emails those customers. Orders canceled earlier are never touched. Run the query
  above before upgrading. If you refunded part of one by hand and meant to keep the
  rest, or settled it some other way, tell the app to leave it alone:

  ```sql
  UPDATE payments SET status = 'PARTIALLY_REFUNDED'
  WHERE "orderId" = (SELECT id FROM orders WHERE number = 1001
    AND "churchId" = (SELECT id FROM churches WHERE slug = 'your-church'));
  ```

  This stays true after the upgrade: canceling an order refunds everything Stripe still
  holds for it, even if you refunded part of it in Stripe and meant to keep the rest.
- **Orders marked refunded whose money never went.** In earlier versions, "Issue
  refund" after a partial refund marked the order refunded without telling Stripe.
  Find them:

  ```sql
  SELECT c.slug, o.number, o."createdAt", p.amount
  FROM orders o
  JOIN payments p ON p."orderId" = o.id
  JOIN churches c ON c.id = o."churchId"
  WHERE o.status = 'REFUNDED' AND p.status = 'PARTIALLY_REFUNDED';
  ```

  Check each in Stripe. If the rest is still owed, open the order and choose **Issue
  refund**. Orders you set aside on purpose with the statement above appear here too.
  After a change of Stripe account such an order stays as it is.
- **Staff refund limit.** It now counts everything refunded on one order, not each
  refund, and it also covers marking an order refunded, one at a time or in bulk.
  Marking an order refunded sends the money back first and fails if Stripe refuses.
  Staff can no longer cancel in bulk what they cannot cancel one at a time.
- **If you call the refund API yourself**, send `expectedRefundedCents`: what the
  order had refunded when you looked, `0` for none. Without it the request is refused.
- **A refund Stripe never confirmed** shows on the order with **Try the refund again**.
  The no-show sweep also tries it for 7 days. A refund cannot be sent twice this way.
- **If you changed your Stripe account,** payments taken before the change can only be
  refunded in the old account. The app cannot do it. Ignore a "not confirmed" note on
  such an order once you have refunded it there.
- **Check who your owners are.** Administrators could give anyone, themselves included,
  the Owner role. Open the Team page and remove it from anyone who should not have it.
  Only an owner can now give or take it away. To find a church left with no active
  owner, and give it back to somebody already on its team:

  ```sql
  SELECT c.slug FROM churches c WHERE NOT EXISTS (
    SELECT 1 FROM memberships m
    WHERE m."churchId" = c.id AND m.status = 'ACTIVE' AND 'OWNER' = ANY (m.roles));

  UPDATE memberships SET roles = '{OWNER}', status = 'ACTIVE', "updatedAt" = now()
  WHERE "userId" = (SELECT id FROM users WHERE email = 'person@example.org')
    AND "churchId" = (SELECT id FROM churches WHERE slug = 'your-church');
  ```
- **Card payment needs the webhook secret.** A church with Stripe keys but no webhook
  secret is no longer offered card payment, because a paid order stayed a draft. The
  payment settings page says what is missing.
- **Unfinished guest orders.** Guest orders that showed an error were still saved,
  as `DRAFT` orders with no captured payment. They never reached the kitchen.
- **Guest orders are now checked by the server**, cash and card alike. Orders that
  went through before are refused when an item is sold out or switched off; over its
  per-order limit; missing a required choice, or with too many; mixing two sales;
  before the sale opens or after its closing time, even if the sale is still marked
  open; or at a pickup time that is past, outside your pickup hours (10:00 to 20:00
  unless you changed them, on your church's clock) or full. Look over your sales'
  opening and closing times before upgrading.
- **If you have delivery zones,** a delivery needs a street address and a postcode in
  one of them, meets that zone's minimum, and pays that zone's fee. Without zones,
  the checkout page does not take delivery, as before; the order API still does, free
  and to any address. Staff and volunteer orders are not held to these rules.
- **Pickup, delivery and dine-in** that you have switched off are now refused. A sale
  outside its opening and closing times is also gone from the menu.
- **Changed prices are no longer charged silently.** Guests are shown the new prices
  and order again. Anyone with the checkout page open during the upgrade is asked to
  reload it. If you call the guest order or checkout API yourself, send
  `expectedTotal`: the total in cents, fee and tip included.
- **Messages are limited.** In an hour: five to one email address or phone number, 300
  for one church, 60 from one visitor, and five sign-in links to one address. Over
  that the order is still taken and no message is sent. Behind two or more proxies,
  set `TRUSTED_PROXY_HOPS`.
- **Guest orders and customers.** A guest order no longer changes the customer already
  stored under that phone number. The order page no longer offers to text a sign-in link
  to the guest's phone. Drivers and viewers no longer have the kitchen screens.
- **Customer details are for those who serve customers.** Viewers no longer see the
  orders list, order pages, customers, deliveries, the drivers page or the orders
  export. Cooks keep the kitchen screens and drivers their own deliveries (at `/d`, where
  signing in now takes them), and neither sees orders or customers. A volunteer coordinator or treasurer who needs the orders
  list or its export should be given the Staff role on the Team page. Staff can also
  take orders and refund up to the cap.
- **Tell Stripe to report failed refunds.** In your Stripe webhook, also tick
  `charge.refund.updated` and `refund.failed`. A refund that fails later then shows on
  the order, so it can be sent again. Without them the order goes on saying refunded.
  Customers already emailed that they were refunded are not written to again, so tell
  them yourself if that refund failed.
- **A refund made in pieces in Stripe's own dashboard** is kept here as one total. If
  one piece fails, send that piece again in Stripe, not here: the app still counts it
  as refunded.
- **Old invitations.** Invitation emails sent before this version link to a page
  that does not exist. Revoke those invitations on the Team page and invite again.

Nothing about your address is built into the app image. Set `PLATFORM_ROOT_DOMAIN`, `NEXTAUTH_URL` and the rest of [Configuration](#configuration) on the container.

<details>
<summary>Start empty instead, or run it without Docker</summary>

**Empty instance.** Drop the demo profile:

```bash
docker compose -f docker/docker-compose.yml up -d --build
```

There is then no account to sign in with. Create the first one with
`pnpm db:seed` against the database, or bring the stack up once with
`--profile demo`.

**Local Node.** Requires Node 22+, pnpm, and a PostgreSQL 16 you provide:

```bash
pnpm install
cp .env.example .env.local        # set DATABASE_URL at minimum
pnpm prisma migrate dev
pnpm dev                          # http://localhost:3000
```

Note the port: Docker publishes on **3001**, `pnpm dev` serves on **3000**.

</details>

<details>
<summary>Deploy to Vercel</summary>

[![Deploy with Vercel](https://vercel.com/button)](https://vercel.com/new/clone?repository-url=https://github.com/24Skater/steward-table)

Set the variables from `.env.example` in the Vercel project settings. You still
need a PostgreSQL instance and S3-compatible storage — Vercel provides neither.

</details>

---

## Configuration

Full list in [`.env.example`](.env.example). These are the ones that decide
whether the app works.

| Variable | Required | Default | What it does |
| --- | :--: | --- | --- |
| `DATABASE_URL` | yes | — | PostgreSQL 16 connection string |
| `NEXTAUTH_SECRET` | yes | — | Session signing key — `openssl rand -base64 32` |
| `NEXTAUTH_URL` | yes, unless `PLATFORM_CHURCH_HOST` is set | — | The app's own public URL |
| `PLATFORM_ROOT_DOMAIN` | in production | `localhost:3000` | Root domain for app and storefront hosts and email senders |
| `APP_URL` | no | derived from the root domain | Overrides the app's base URL, for previews and tunnels |
| `PLATFORM_CHURCH_HOST` | no | unset | One hostname per church, e.g. `{slug}-table.example.org`. See [a host for each church](docs/MULTI-TENANCY.md#a-host-for-each-church) |
| `CRON_SECRET` | for scheduled jobs | — | Bearer token for `/api/cron/no-show-sweep`, which refuses every call without it |
| `AUTH_TRUST_HOST` | on CI | `true` | Required behind a proxy and on CI runners |
| `TRUSTED_PROXY_HOPS` | behind two or more proxies | `1` | How many proxies add to `X-Forwarded-For`, so that message limits count the visitor and not a proxy. A CDN in front of Caddy is `2`, and also needs the CDN in Caddy's `trusted_proxies` |
| `ENCRYPTION_KEY` | for Stripe | — | AES-256-GCM key for stored church API keys |
| `GOOGLE_CLIENT_ID` / `_SECRET` | no | — | Google sign-in; callback `[NEXTAUTH_URL]/auth/callback/google`. Not offered with `PLATFORM_CHURCH_HOST` |
| `RESEND_API_KEY` | no | — | Emailed sign-in links and receipts |
| `R2_*` | no | — | S3-compatible image storage; the bundled gateway locally |
| `TWILIO_*` | no | — | SMS order notifications |

With none of the optional providers set, email and password is the only way in.

---

## Architecture

```
        Customer                Volunteers                  Drivers
            │                       │                          │
   ┌────────▼────────┐   ┌──────────▼─────────┐   ┌───────────▼────────┐
   │   (storefront)  │   │  (dashboard)       │   │  assigned orders   │
   │  guest checkout │   │  (kitchen) display │   │  + status updates  │
   └────────┬────────┘   └──────────┬─────────┘   └───────────┬────────┘
            └───────────────┬───────┴─────────────────────────┘
                            │
                 ┌──────────▼──────────┐
                 │   Next.js 15 app    │
                 │  tenancy guard on   │
                 │  every Prisma call  │
                 └──────────┬──────────┘
                            │
        ┌───────────────────┼───────────────────┐
        │                   │                   │
  ┌─────▼─────┐   ┌─────────▼────────┐   ┌──────▼──────┐
  │ Postgres  │   │ LISTEN/NOTIFY    │   │ S3 storage  │
  │    16     │──▶│      → SSE       │   │   images    │
  └───────────┘   └──────────────────┘   └─────────────┘
```

**The tenancy guard throws; it does not inject.** A Prisma query against a
tenanted model with no `churchId` raises rather than quietly returning every
church's rows. An injecting guard would silently change what a query means; a
throwing one makes the caller say what they meant. Models are classified in
three sets and a test checks those sets against Prisma's DMMF, so a new model
cannot skip classification without failing CI.

**Realtime is Postgres, not a second service.** `LISTEN/NOTIFY` feeds
server-sent events. There is no Redis and no websocket server to operate.

**The church holds its own Stripe keys**, encrypted with AES-256-GCM in the
`ApiKey` table. Money moves between the congregation and the church, never
through us.

Full reasoning in [`docs/MULTI-TENANCY.md`](docs/MULTI-TENANCY.md).

### Roles

Six, with admin-chain inheritance — OWNER supersedes ADMIN supersedes STAFF.

| Role | Can do |
| --- | --- |
| `OWNER` | Everything, including billing and deleting the church |
| `ADMIN` | Day-to-day administration; inherits STAFF |
| `STAFF` | Take orders, serve customers, refund up to a cap |
| `COOK` | Kitchen display only; mark ready, adjust inventory |
| `DRIVER` | Their own assigned orders, and nothing else |
| `VIEWER` | Aggregated reports, with no customer PII |

Every permission denial is written to the audit log.

### Stack

| Layer | Choice |
| --- | --- |
| Framework | Next.js 15, App Router |
| Language | TypeScript, strict |
| UI | Tailwind CSS, shadcn/ui, lucide-react |
| Auth | Auth.js v5 |
| Database | PostgreSQL 16 via Prisma 6 |
| Payments | Stripe — church-owned keys by default |
| Storage | S3-compatible: Cloudflare R2, or Versity S3 Gateway self-hosted |
| Realtime | Postgres `LISTEN/NOTIFY` → SSE |
| Email / SMS | Resend or SMTP · Twilio, optional |
| Testing | Vitest, Playwright |
| Tooling | pnpm, Biome |

---

## Status

Pre-production. No paying churches and no live congregational data yet, which is
said plainly because it is the thing a church most needs to know before trusting
it with an order book.

**Working and verified end to end:** storefront and guest checkout, the order
state machine, kitchen display, driver assignment, role enforcement including
the deny log, inventory reserve and restock, multi-tenant isolation with
cross-tenant writes refused, and English/Spanish on customer-visible copy.

**Not yet proven:** Stripe has never run a live test-mode checkout here. Payment
configuration exists and is unexercised.

**Known limits:** SMS requires a Twilio account you pay for. The app has not been
run against more than a handful of churches on one deployment.

---

## The Steward family

Steward is five applications on one design system. Each one runs standalone and
self-hosted — nothing here requires the others, or us.

| Application                                                 | What it does                                 |
| ----------------------------------------------------------- | -------------------------------------------- |
| **[Congregation](https://github.com/24Skater/StewardChMS)** | Members, giving, worship planning, reporting |
| **[StewardPOS](https://github.com/24Skater/stewardpos)**    | Point of sale, inventory, returns            |
| **[Table](https://github.com/24Skater/steward-table)**      | Food orders, kitchen display, delivery       |
| **[VBS](https://github.com/24Skater/StewardVBS)**           | Registration, check-in, reporting            |
| **[Display](https://github.com/24Skater/steward-display)**  | Lobby screens, announcements, TV pairing     |

They share one design system — [Steward Brand](https://github.com/24Skater/steward-brand),
the tokens, components and icons every screen is built from.

---

## Documentation

| Document | What is in it |
| --- | --- |
| [`docs/MULTI-TENANCY.md`](docs/MULTI-TENANCY.md) | The tenancy guard, model classification, host resolution |
| [`CLAUDE.md`](CLAUDE.md) | Schema gotchas, RBAC action strings, the load-bearing casts |
| [`.env.example`](.env.example) | Every environment variable |
| [`CONTRIBUTING.md`](CONTRIBUTING.md) | Development setup and conventions |

---

## Security

Report vulnerabilities privately — see [`SECURITY.md`](SECURITY.md). Please do
not open a public issue for one.

What the app does on its own behalf: church Stripe credentials are encrypted at
rest with AES-256-GCM and never stored in plaintext settings; every permission
denial is recorded; the tenancy guard fails closed, refusing a query rather than
widening it.

---

## Contributing

External pull requests are paused pending LLC formation and CLA infrastructure.
Issues and discussion are welcome now, and the pause is about paperwork rather
than interest. See [`CONTRIBUTING.md`](CONTRIBUTING.md).

---

## Licence

Dual-licensed:

- **[AGPL-3.0](LICENSE)** for open-source use
- **[Commercial](COMMERCIAL_LICENSE.md)** for organisations that cannot comply with AGPL-3.0

Copyright (c) 2026 Steward. Entity formation pending.
