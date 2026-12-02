# Payments: Stripe Checkout

This module takes payment for orders using **Stripe Checkout** (Stripe's hosted payment page).
It is built around one rule:

> **An order is only marked paid when Stripe says so through a signed webhook (or when we ask Stripe directly).**
> The browser coming back to our site proves nothing.

**Contents**

1. [At a glance](#1-at-a-glance)
2. [Files](#2-files)
3. [Endpoints](#3-endpoints)
4. [Configuration](#4-configuration)
5. [Run it locally](#5-run-it-locally)
6. [The full flow](#6-the-full-flow)
7. [Step by step](#7-step-by-step)
8. [Expiry and cancellation](#8-expiry-and-cancellation)
9. [Timing rules](#9-timing-rules)
10. [States](#10-states)
11. [Safety guarantees](#11-safety-guarantees)
12. [Data model](#12-data-model)
13. [Error reference](#13-error-reference)
14. [Observability and operations](#14-observability-and-operations)
15. [Testing](#15-testing)
16. [Production checklist](#16-production-checklist)
17. [Troubleshooting](#17-troubleshooting)
18. [Known limitations](#18-known-limitations)

---

## 1. At a glance

|                    |                                                                                               |
| ------------------ | --------------------------------------------------------------------------------------------- |
| Payment page       | Stripe-hosted Checkout, **cards only**                                                        |
| Source of truth    | Signed Stripe webhook (`stripe-signature` header, raw body)                                   |
| Stock              | Reserved for **60 min** when the order is created; sold on payment; released on expiry/cancel |
| Checkout window    | Start checkout within **~24 min** of creating the order                                       |
| Duplicates         | Every Stripe event id is processed once; an order can only be paid once                       |
| Money check        | Stripe's charged amount (cents) and currency must equal our stored total                      |
| Emails             | Payment confirmation is queued through a transactional outbox                                 |
| Abandoned orders   | Released by a sweeper in the worker, after checking with Stripe                               |
| Stripe API version | Pinned: `STRIPE_API_VERSION` in `stripe.service.ts` (SDK's version, `2026-09-30.endive`)      |

---

## 2. Files

| File                                       | Responsibility                                                                        |
| ------------------------------------------ | ------------------------------------------------------------------------------------- |
| `payment.routes.ts`                        | URL → handler mapping                                                                 |
| `payment.controller.ts`                    | Reads the HTTP request, calls the service, writes the response                        |
| `payment.service.ts`                       | Business rules: checkout, webhook handling, applying a paid session, closing checkout |
| `order-expiry.service.ts`                  | Sweeper that releases stock from abandoned orders                                     |
| `payment.repository.ts`                    | Database work, including the atomic "finalize payment" transaction                    |
| `stripe.service.ts`                        | The only file that calls Stripe (create / retrieve / expire session, verify webhook)  |
| `payment.constants.ts`                     | All timing rules in one place                                                         |
| `../orders/order.repository.ts`            | Stock reservation, release, expiry, cancellation                                      |
| `../../workers/email.worker.ts`            | Runs the outbox publisher, email sender and expiry sweeper                            |
| `../../tests/payments.integration.test.ts` | End-to-end tests for every path below                                                 |

---

## 3. Endpoints

All paths also work under `/v1/...` instead of `/api/v1/...`.

| Method | Path                          | Auth                    | Purpose                                                 |
| ------ | ----------------------------- | ----------------------- | ------------------------------------------------------- |
| `POST` | `/api/v1/orders`              | Bearer                  | Create order and reserve stock _(orders module)_        |
| `POST` | `/api/v1/orders/:id/checkout` | Bearer (owner)          | Get a Stripe checkout URL                               |
| `GET`  | `/api/v1/orders/:id/payment`  | Bearer (owner or ADMIN) | Trusted payment status                                  |
| `POST` | `/api/v1/orders/:id/cancel`   | Bearer (owner or ADMIN) | Cancel, also during checkout _(orders module)_          |
| `POST` | `/api/v1/webhooks/stripe`     | Stripe signature        | Receives Stripe events                                  |
| `GET`  | `/checkout/return`            | Public                  | Landing page after Stripe; **does not confirm payment** |

### `POST /api/v1/orders/:id/checkout`

No request body.

```json
{
  "status": "success",
  "message": "Stripe checkout session initialized",
  "data": {
    "checkoutUrl": "https://checkout.stripe.com/c/pay/cs_test_...",
    "sessionId": "cs_test_..."
  }
}
```

### `GET /api/v1/orders/:id/payment`

```json
{
  "status": "success",
  "data": {
    "orderId": "54e0d31e-...",
    "orderStatus": "PAID",
    "totalAmount": "49.98",
    "currency": "USD",
    "paymentStatus": "COMPLETED",
    "paymentDetails": { "id": "...", "status": "COMPLETED", "createdAt": "..." }
  }
}
```

`paymentStatus` is `NONE` when checkout was never started.

### `POST /api/v1/webhooks/stripe`

Called by Stripe only. Always answers `{ "received": true, "result": { ... } }` on success, where `result` is one of:

| `result`                                                   | Meaning                                                         |
| ---------------------------------------------------------- | --------------------------------------------------------------- |
| `{ processed: true, duplicate: false }`                    | Payment applied, order is now `PAID`                            |
| `{ processed: true, duplicate: true }`                     | Already applied earlier; nothing changed                        |
| `{ processed: true, awaitingPayment: true }`               | Session completed but not paid; nothing changed                 |
| `{ processed: true, orderExpired: true \| false }`         | Session ended unpaid; order expired (or already wasn't pending) |
| `{ processed: false, needsReconciliation: true, orderId }` | Money captured but can't be applied; recorded for a human       |
| `{ processed: true, ignoredType: "..." }`                  | Event type we don't handle                                      |

---

## 4. Configuration

Read from `.env` through `src/config/env.ts`.

| Variable                | Required                             | Used for                                                                                            |
| ----------------------- | ------------------------------------ | --------------------------------------------------------------------------------------------------- |
| `STRIPE_SECRET_KEY`     | For payments                         | Stripe API calls. Missing or containing `placeholder` → endpoints return `503 PAYMENTS_UNAVAILABLE` |
| `STRIPE_WEBHOOK_SECRET` | For webhooks                         | Verifying webhook signatures. Locally this is the `whsec_...` printed by `stripe listen`            |
| `PUBLIC_BASE_URL`       | No (default `http://localhost:3000`) | Builds the `success_url` / `cancel_url`                                                             |
| `EMAIL_TRANSPORT`       | No (default `log`)                   | `log` only prints emails (dev); `webhook` sends them (prod)                                         |

Never commit real keys. `.env` is gitignored; `.env.example` holds placeholders only.

---

## 5. Run it locally

You need **three terminals**:

```bash
# 1. API
npm run dev

# 2. Worker: sends emails, publishes the outbox, expires abandoned orders
npm run worker

# 3. Forward Stripe webhooks to localhost (Stripe can't reach localhost by itself)
stripe login   # first time only
stripe listen \
  --events checkout.session.completed,checkout.session.expired,checkout.session.async_payment_succeeded,checkout.session.async_payment_failed \
  --forward-to localhost:3000/api/v1/webhooks/stripe
```

`stripe listen` prints `Your webhook signing secret is whsec_...`. Put that value in `.env` as `STRIPE_WEBHOOK_SECRET` and restart the API. The Dashboard's secret will **not** work with the CLI.

Then:

```bash
# Create an order (reserves stock)
curl -X POST http://localhost:3000/api/v1/orders \
  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"items":[{"productId":"<product-uuid>","quantity":1}]}'

# Start checkout and open the returned checkoutUrl in a browser
curl -X POST http://localhost:3000/api/v1/orders/<order-id>/checkout \
  -H "Authorization: Bearer $TOKEN"
```

Pay with test card `4242 4242 4242 4242`, any future expiry, any CVC. In the `stripe listen` terminal you should see:

```
--> checkout.session.completed [evt_...]
<-- [200] POST http://localhost:3000/api/v1/webhooks/stripe [evt_...]
```

Then `GET /api/v1/orders/<order-id>/payment` shows `PAID` / `COMPLETED`.

---

## 6. The full flow

```mermaid
sequenceDiagram
    autonumber
    actor C as Customer (browser)
    participant API as Our API
    participant DB as PostgreSQL
    participant S as Stripe
    participant W as Worker

    C->>API: POST /orders (items)
    API->>DB: reserve stock, order = PENDING_PAYMENT (expires in 60 min)
    API-->>C: orderId

    C->>API: POST /orders/{id}/checkout
    API->>S: create Checkout session (card only, ends 5 min before reservation)
    API->>DB: payment = PENDING
    API-->>C: checkoutUrl

    C->>S: pays on Stripe's page
    S-->>C: redirect to /checkout/return (display only)

    S->>API: signed webhook: checkout.session.completed
    API->>DB: ONE transaction: order PAID, stock sold, payment COMPLETED, email queued
    API-->>S: 200

    W->>DB: read outbox
    W-->>C: "Your payment was confirmed" email

    C->>API: GET /orders/{id}/payment (poll)
    API-->>C: PAID
```

---

## 7. Step by step

### Step 1: Create the order _(orders module)_

`POST /orders` checks each product (exists, `ACTIVE`, enough stock, single currency) and, in one transaction, moves the stock from `available` to `reserved`. Prices come from the database, never the client. The order starts as `PENDING_PAYMENT` with `expiresAt` = now + 60 minutes.

### Step 2: Start checkout (`initiateCheckout`)

Checks run in this order:

| #   | Check                                                                         | Fails with                 |
| --- | ----------------------------------------------------------------------------- | -------------------------- |
| 1   | Order exists                                                                  | `404`                      |
| 2   | Caller owns it                                                                | `403`                      |
| 3   | Status is `PENDING_PAYMENT`                                                   | `400`                      |
| 4   | Is there already a `PENDING` payment with a session? Ask Stripe:              |                            |
|     | • session `open` → **return the same URL** (no duplicate session)             | –                          |
|     | • session `complete` (paid, webhook not here yet) → **apply the payment now** | `409` "already received"   |
|     | • session `expired` → **expire the order and release stock**                  | `409` "create a new order" |
| 5   | More than **36 minutes** of reservation left (only for a _new_ session)       | `409`                      |

Then a Stripe session is created and a `Payment` row is stored as `PENDING`.

Session settings (`createStripeCheckoutSession`):

| Setting                                    | Value                                  | Why                                                            |
| ------------------------------------------ | -------------------------------------- | -------------------------------------------------------------- |
| `mode`                                     | `payment`                              | One-off payment                                                |
| `allowed_payment_method_types`             | `["card"]`                             | Card results are final at completion; no delayed bank payments |
| `client_reference_id` + `metadata.orderId` | order id                               | The webhook requires both to match                             |
| `line_items`                               | from the order, `unit_amount` in cents | Stripe uses integer minor units                                |
| `expires_at`                               | reservation end − 5 min                | Customer can never pay for released stock                      |
| `success_url` / `cancel_url`               | `/checkout/return?...`                 | For the browser only                                           |
| idempotency key                            | `checkout:{orderId}`                   | Retries return the same session                                |

### Step 3: Customer pays

This happens entirely on Stripe's page. Afterwards Stripe redirects the browser to `/checkout/return`. That page says payment is _not_ confirmed there. The browser can close or lose connection at any time, so it is never trusted.

### Step 4: Webhook (`processStripeWebhook`)

1. **Verify the signature** against the raw body. `app.ts` mounts `express.raw()` for this path _before_ the JSON parser; re-serialized JSON would not match the signature. Bad or missing signature → `401`.
2. **Route by event type:**

| Event                                      | Action                                        |
| ------------------------------------------ | --------------------------------------------- |
| `checkout.session.completed`               | Paid path (below)                             |
| `checkout.session.async_payment_succeeded` | Paid path (below)                             |
| `checkout.session.expired`                 | Expire order, release stock, payment `FAILED` |
| `checkout.session.async_payment_failed`    | Expire order, release stock, payment `FAILED` |
| anything else                              | Acknowledge with `200`, ignore                |

3. **Paid path (`applyPaidSession`):**
   - `payment_status` must be `paid`, otherwise nothing changes.
   - `metadata.orderId` must equal `client_reference_id`, and amount/currency must be present → otherwise `400`.
   - Then the atomic transaction below runs.

#### The atomic transaction (`finalizePaymentAndStockAtomic`)

All of this commits together, or none of it does:

| #   | Step                                                            | If it fails                                                      |
| --- | --------------------------------------------------------------- | ---------------------------------------------------------------- |
| 1   | Insert `PaymentEvent` with the unique Stripe event id           | Duplicate delivery → rolled back, answered `duplicate: true`     |
| 2   | Find the `Payment` by session id; it must belong to this order  | `409`, Stripe retries                                            |
| 3   | Currencies match, and `order.totalAmount × 100 == amount_total` | **Reconciliation**                                               |
| 4   | Order already `PAID`? Mark event `SKIPPED_ALREADY_PAID`, stop   | – (no stock touched)                                             |
| 5   | Order must still be `PENDING_PAYMENT` (stock still reserved)    | **Reconciliation** (customer paid for a cancelled/expired order) |
| 6   | Conditional update `PENDING_PAYMENT → PAID`                     | `409`, Stripe retries                                            |
| 7   | Release each item's reservation (stock is now sold)             | **Reconciliation** (inventory mismatch)                          |
| 8   | Payment → `COMPLETED`, store `payment_intent`                   | –                                                                |
| 9   | Insert `OutboxEvent` `PAYMENT_CONFIRMED`                        | –                                                                |

**Reconciliation** means: the money was captured but can't be applied automatically. The transaction rolls back, a `PaymentEvent` row with `NEEDS_RECONCILIATION` is saved separately (with the order id and reason), an error is logged, and Stripe gets `200` so it stops retrying. A person then refunds or fixes it (see [§14](#14-observability-and-operations)).

Note step 5 deliberately ignores the `expiresAt` clock. While the order is `PENDING_PAYMENT` its stock is still reserved, so a webhook that arrives a little late is accepted. Only the sweeper releases reservations, and it asks Stripe first.

### Step 5: Show the result

The frontend polls the status endpoint after the redirect:

```ts
async function waitForPayment(orderId: string) {
  for (let i = 0; i < 10; i++) {
    const res = await api.get(`/api/v1/orders/${orderId}/payment`);
    if (res.data.data.orderStatus === "PAID") return "paid";
    await new Promise((r) => setTimeout(r, 2000));
  }
  return "pending"; // "Payment is processing, we'll email you"
}
```

Recommended frontend pattern: create the order and call checkout **in the same click**, disable the button after the first click, redirect to `checkoutUrl`, then poll as above. Retrying _checkout_ is safe; retrying _create order_ reserves stock again.

---

## 8. Expiry and cancellation

### Expiry sweeper (`expireStaleOrders`)

Runs in the worker every 60 seconds (and once at startup). It picks up `PENDING_PAYMENT` orders whose reservation ended more than 2 minutes ago (50 per run, oldest first).

**Golden rule: never release stock the customer may have paid for.**

```mermaid
flowchart TD
    A[Overdue PENDING_PAYMENT order] --> B{Has a PENDING<br/>Stripe session?}
    B -- No --> X[Expire order<br/>release stock]
    B -- Yes --> C[Close the session on Stripe<br/>and read its final state]
    C -->|Stripe unreachable| S[Skip, retry next run]
    C -->|complete + paid| P[Apply payment<br/>order PAID]
    C -->|complete + unpaid| S
    C -->|still open| S
    C -->|expired| X
```

Running several workers at once is safe: every state change is a conditional update, so only one of them wins.

### Cancel (`POST /orders/:id/cancel`)

1. Check the caller owns the order (or is ADMIN). This happens **before** touching Stripe, so nobody can close someone else's checkout.
2. If checkout was started, close the Stripe session and read its state:
   - paid → apply the payment, answer `409` "already paid"
   - still open → `409` "try again shortly"
   - closed → continue
3. In one transaction: order → `CANCELLED`, stock released, payment → `FAILED`.

---

## 9. Timing rules

All values live in `payment.constants.ts`.

```
0 min        order created, stock reserved
│
├── checkout can start (needs > 36 min left) ──┤ ~24 min
│
│            ...customer pays on Stripe...
│
55 min       Stripe session ends (5 min before the reservation)
60 min       reservation ends (expiresAt)
62 min       sweeper may release the stock (2 min grace), after asking Stripe
```

| Constant                               | Value | Reason                                                    |
| -------------------------------------- | ----- | --------------------------------------------------------- |
| `STRIPE_MIN_SESSION_MINUTES`           | 30    | Stripe rejects shorter Checkout sessions                  |
| `SESSION_END_BUFFER_MINUTES`           | 5     | Stripe stops taking money before we release stock         |
| `CHECKOUT_SAFETY_MINUTES`              | 1     | Clock skew / latency                                      |
| `MIN_RESERVATION_MINUTES_FOR_CHECKOUT` | 36    | Sum of the three above                                    |
| `EXPIRY_GRACE_MINUTES`                 | 2     | Gives in-flight webhooks a moment before the sweeper acts |

---

## 10. States

### Order

```mermaid
stateDiagram-v2
    [*] --> PENDING_PAYMENT: order created, stock reserved
    PENDING_PAYMENT --> PAID: paid session (webhook, or found by checkout / cancel / sweeper)
    PENDING_PAYMENT --> EXPIRED: session expired or failed, or sweeper
    PENDING_PAYMENT --> CANCELLED: owner/admin cancels
    PAID --> [*]
    EXPIRED --> [*]
    CANCELLED --> [*]
```

### Payment

| Status      | Set when                                                  |
| ----------- | --------------------------------------------------------- |
| `PENDING`   | Checkout session created                                  |
| `COMPLETED` | Payment applied (order `PAID`)                            |
| `FAILED`    | Session expired/failed, order expired, or order cancelled |

### Stock (one item, quantity 2, product stock 10)

| Moment                   | available | reserved     |
| ------------------------ | --------- | ------------ |
| Product created          | 10        | 0            |
| Order created            | 8         | 2            |
| Paid                     | 8         | 0 _(2 sold)_ |
| _or_ expired / cancelled | 10        | 0            |

---

## 11. Safety guarantees

| Risk                                      | How it's handled                                                            |
| ----------------------------------------- | --------------------------------------------------------------------------- |
| Forged webhook                            | Signature verified on the raw body; `401` otherwise                         |
| Tampered price                            | Prices from DB; Stripe's charged cents must equal our total                 |
| Same event delivered twice                | Unique `providerEventId`; second delivery is a no-op                        |
| Two different "paid" events for one order | Already-`PAID` check; stock is sold once                                    |
| Double-click on checkout                  | Open session reused + Stripe idempotency key + upsert that never overwrites |
| Browser closes after paying               | Webhook is the source of truth; checkout/cancel/sweeper also ask Stripe     |
| Webhook arrives after `expiresAt`         | Accepted while the order is still `PENDING_PAYMENT`                         |
| Stock stuck by abandoned checkouts        | `checkout.session.expired` webhook + sweeper                                |
| Sweeper releases paid stock               | Sweeper closes and re-reads the Stripe session first                        |
| Customer pays for released stock          | Stripe session ends 5 min before the reservation                            |
| Captured payment can't be applied         | Durable `NEEDS_RECONCILIATION` record + error log                           |
| "Paid but no email"                       | Outbox row in the same transaction; queue errors are retried                |
| Concurrent sweeper / webhook / cancel     | Conditional `updateMany` on status; exactly one wins                        |
| User deleted                              | `onDelete: Restrict` keeps orders and payments                              |
| Stripe API changes                        | API version pinned                                                          |
| Secrets in logs                           | Only ids, statuses and amounts are logged                                   |

---

## 12. Data model

**`Payment`**: one row per Checkout session.

| Field                   | Notes                                             |
| ----------------------- | ------------------------------------------------- |
| `orderId`               | Owning order (`Restrict` on delete)               |
| `stripeSessionId`       | Unique; links webhook events to this row          |
| `stripePaymentIntentId` | Unique; stored on completion (needed for refunds) |
| `status`                | `PENDING` / `COMPLETED` / `FAILED`                |
| `amount`, `currency`    | Copied from the order at checkout                 |

**`PaymentEvent`**: one row per processed payment event.

| Field                     | Notes                                                                                                             |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `providerEventId`         | Unique. A Stripe `evt_...`, or a synthetic id like `sweeper-reconcile:cs_...` when we found the payment ourselves |
| `eventType`               | Stripe event type, or `reconcile.*`                                                                               |
| `processingStatus`        | `SUCCESS`, `SKIPPED_ALREADY_PAID` or `NEEDS_RECONCILIATION`                                                       |
| `orderId`, `errorMessage` | Filled for `NEEDS_RECONCILIATION`                                                                                 |

**`OutboxEvent`** `PAYMENT_CONFIRMED`, with `sourceId = payment:{orderId}:confirmed` (unique, so one email per order).

---

## 13. Error reference

All errors use `{ "code": "...", "message": "..." }`.

| Endpoint           | Status        | When                                                                                                               |
| ------------------ | ------------- | ------------------------------------------------------------------------------------------------------------------ |
| checkout           | `400`         | Order not `PENDING_PAYMENT`                                                                                        |
| checkout           | `403`         | Not your order                                                                                                     |
| checkout           | `404`         | Order not found                                                                                                    |
| checkout           | `409`         | Less than 36 min left · previous session expired (order released) · already paid · session temporarily unavailable |
| checkout           | `502`         | Stripe returned a session without a URL                                                                            |
| checkout / webhook | `503`         | `PAYMENTS_UNAVAILABLE`: Stripe key or webhook secret missing/placeholder                                           |
| payment status     | `403` / `404` | Not owner or admin / not found                                                                                     |
| cancel             | `409`         | Already paid · checkout still open · finalized concurrently                                                        |
| webhook            | `400`         | Not a checkout session, or order/amount fields missing or mismatched                                               |
| webhook            | `401`         | Missing or invalid signature                                                                                       |
| webhook            | `409`         | Transient conflict; Stripe retries automatically                                                                   |

---

## 14. Observability and operations

Every step logs with `orderId`, `sessionId` and `eventId`. Useful log lines:

| Log message                                                     | Meaning                                                    |
| --------------------------------------------------------------- | ---------------------------------------------------------- |
| `Pending payment recorded; awaiting Stripe webhook`             | Checkout created                                           |
| `Stripe webhook request received`                               | Stripe reached the server (if you never see this, see §17) |
| `Stripe webhook rejected: signature verification failed`        | Wrong `STRIPE_WEBHOOK_SECRET`                              |
| `Payment confirmed: order marked PAID...`                       | Success                                                    |
| `Stripe payment already applied; duplicate ignored`             | Harmless retry                                             |
| `Stripe session ended unpaid: order expired and stock released` | Abandoned checkout cleaned up                              |
| `Sweeper found a paid session the webhook had not applied`      | A webhook was missed and recovered                         |
| `PAYMENT NEEDS RECONCILIATION`                                  | **Action needed**: alert on this                           |

Open reconciliation cases:

```sql
SELECT "providerEventId", "orderId", "errorMessage", "processedAt"
FROM "PaymentEvent"
WHERE "processingStatus" = 'NEEDS_RECONCILIATION'
ORDER BY "processedAt" DESC;
```

Typical fix: refund the payment in the Stripe Dashboard (the `payment_intent` is in the log line), then note the case as handled.

Set `LOG_LEVEL=debug` to also see session lookups and status reads.

---

## 15. Testing

```bash
npx tsx --test src/tests/payments.integration.test.ts   # payment tests only
npm test                                                 # everything
```

The tests use a real PostgreSQL database and **no Stripe network calls**. Webhooks are signed locally with Stripe's own `generateTestHeaderString`, so they go through the real signature check. Sweeper tests inject a fake Stripe and a clock in the year 2000, so they can never touch real data in your dev database.

Covered: wrong signature · successful payment (order, payment, stock, outbox) · duplicate and second event · late webhook after `expiresAt` · amount mismatch → reconciliation · payment for an expired order · completed-but-unpaid · session expired (idempotent) · ignored event types · sweeper for every Stripe state (no session, paid, expired, still open, Stripe down) · grace period · cancel during checkout · timing constants.

Not covered by automated tests: real Stripe API calls (session create/retrieve/expire). Verify those with one test-mode payment end to end.

`stripe trigger checkout.session.completed` creates a session **without** our order metadata, so the webhook answers `400`. That's expected. Use the real flow from §5 instead.

---

## 16. Production checklist

- [ ] `npm run db:deploy` applied (includes `20261106120000_payments_production_hardening`)
- [ ] Live `STRIPE_SECRET_KEY` and the endpoint's `STRIPE_WEBHOOK_SECRET` set as secrets (not in git)
- [ ] `PUBLIC_BASE_URL` set to the public domain
- [ ] Stripe Dashboard webhook endpoint → `https://<domain>/api/v1/webhooks/stripe`, subscribed to:
      `checkout.session.completed`, `checkout.session.expired`, `checkout.session.async_payment_succeeded`, `checkout.session.async_payment_failed`
- [ ] Endpoint API version set to `STRIPE_API_VERSION` (`2026-09-30.endive`)
- [ ] Worker running (`npm run worker:prod`); without it abandoned orders are never released and emails are never sent
- [ ] `EMAIL_TRANSPORT=webhook` with `EMAIL_API_URL` / `EMAIL_API_KEY`
- [ ] Alert on the `PAYMENT NEEDS RECONCILIATION` log line
- [ ] One real test-mode payment done end to end

---

## 17. Troubleshooting

| Symptom                                                                           | Cause                                                      | Fix                                                                                                                                                             |
| --------------------------------------------------------------------------------- | ---------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Paid, but order stays `PENDING_PAYMENT`; no `Stripe webhook request received` log | Stripe can't reach localhost                               | Run `stripe listen ...` (§5)                                                                                                                                    |
| `stripe listen` errors "must specify events"                                      | Newer CLI                                                  | Add `--events ...` (§5)                                                                                                                                         |
| `<-- [401]` in `stripe listen`                                                    | Secret mismatch                                            | Copy the `whsec_` from `stripe listen` into `.env`, restart API                                                                                                 |
| `<-- [404]`                                                                       | Wrong forward URL                                          | Must end in `/api/v1/webhooks/stripe`                                                                                                                           |
| `<-- [400]` on `stripe trigger`                                                   | Triggered sessions have no order metadata                  | Use the real checkout flow                                                                                                                                      |
| `<-- [503]`                                                                       | Stripe key/secret missing or placeholder                   | Fix `.env`                                                                                                                                                      |
| Checkout `409` "Not enough reservation time"                                      | Order older than ~24 min                                   | Create a new order and check out right away                                                                                                                     |
| Payment made while the listener was off                                           | Event never forwarded                                      | Call `POST /orders/:id/checkout` again (it finds the paid session and applies it), or `stripe events resend evt_...`. The sweeper also recovers it after expiry |
| Order never expires, stock stays reserved                                         | Worker not running                                         | `npm run worker`                                                                                                                                                |
| No confirmation email                                                             | Worker not running, or `EMAIL_TRANSPORT=log` (prints only) | Start the worker; check its logs                                                                                                                                |

---

## 18. Known limitations

- **Refunds and disputes** (`charge.refunded`, `charge.dispute.created`) aren't handled: a refunded order stays `PAID`. This needs a product decision (restock or not, partial refunds).
- **No daily Stripe-vs-database report.** The sweeper and checkout/cancel recover missed webhooks per order, but there's no batch audit.
- **Product caches** may show old stock for up to 60 seconds after an order expires.
- **Currencies:** amounts assume two-decimal currencies (USD, EUR, GBP, INR are allowed). Adding a zero-decimal currency like JPY needs a change to the cents conversion.
