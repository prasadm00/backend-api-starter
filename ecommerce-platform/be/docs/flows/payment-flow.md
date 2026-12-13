# Payment Functionality — End-to-End Technical Deep Dive

> Scope: how this project (an Express + Prisma + PostgreSQL + Redis/BullMQ e-commerce API) takes an order from "stock reserved" to "paid", using Stripe Checkout.
> Source of truth: the code under `src/modules/payments`, `src/modules/orders`, `src/common/queue`, `src/workers`, `src/app.ts` and `prisma/schema.prisma`. Where the code does not show something, this document says **"Not confirmed from the provided code."**

Legend used in this document:

- **Confirmed**: read directly in the code.
- **Inference**: my reasoning about why something was done. Not stated in the code.
- **Not confirmed**: not visible in the provided code.

---

## 1. Purpose and outcome

**Problem.** A shop must never sell the same stock twice, never take money for something it can't deliver, and never lose track of a payment, even though payment happens on another company's website (Stripe) and the confirmation arrives later and possibly more than once.

**Who starts it.**

- The **customer** (through the frontend) calls `POST /orders/:id/checkout` after creating an order.
- **Stripe** calls `POST /webhooks/stripe` when the customer pays, or when the payment session ends.
- A **background worker** (the expiry sweeper) runs every 60 seconds to clean up abandoned orders and to catch payments whose webhook was missed.

**What success looks like.**

| Thing                        | Final value                                                                               |
| ---------------------------- | ----------------------------------------------------------------------------------------- |
| `Order.status`               | `PAID`                                                                                    |
| `Payment.status`             | `COMPLETED` (and `stripePaymentIntentId` saved)                                           |
| `Inventory.reservedQuantity` | reduced by the ordered quantity (reserved stock becomes a sale)                           |
| `PaymentEvent`               | one row, `processingStatus = SUCCESS`                                                     |
| `OutboxEvent`                | one `PAYMENT_CONFIRMED` row, later published to the BullMQ queue and turned into an email |

**What "safe failure" looks like.** If the customer never pays, the order becomes `EXPIRED` (or `CANCELLED`) and the reserved stock goes back to `availableQuantity`. If money was taken but can't be applied automatically, a `PaymentEvent` row with `NEEDS_RECONCILIATION` is stored for a human.

---

## 2. One-minute explanation

> "When a user creates an order, we reserve stock for 60 minutes and the order is `PENDING_PAYMENT`. The client then calls `POST /orders/:id/checkout`. We check ownership, status and remaining time, create a Stripe Checkout session whose expiry ends 5 minutes before our reservation, and save a `PENDING` payment. The customer pays on Stripe's hosted page. Stripe then sends a signed webhook. We verify the signature on the raw body, then in one database transaction we record the event id for idempotency, check the amount and currency, move the order to `PAID` with a conditional update, convert reserved stock into a sale, mark the payment `COMPLETED`, and write a `PAYMENT_CONFIRMED` row to a transactional outbox. A separate worker publishes outbox rows to BullMQ and sends the email. A sweeper job releases stock for abandoned orders, but asks Stripe first so it never releases stock for a customer who actually paid. If money arrives but can't be applied, we record `NEEDS_RECONCILIATION` and return 200 so Stripe stops retrying."

---

## 3. Big-picture architecture

### 3.1 Components and responsibilities

| Component                 | File                                      | Responsibility                                                                                                                                 |
| ------------------------- | ----------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| Express app               | `src/app.ts`                              | Mounts `express.raw()` for the webhook **before** `express.json()`, mounts routers, hosts the global error handler, serves `/checkout/return`. |
| Payment router            | `payment.routes.ts`                       | Defines `POST /orders/:id/checkout`, `GET /orders/:id/payment`, `POST /webhooks/stripe`.                                                       |
| `authenticate` middleware | `src/middlewares/auth.ts`                 | Verifies the JWT, re-reads user status and roles from the DB, sets `req.user`. Used on the two customer routes.                                |
| Payment controller        | `payment.controller.ts`                   | Thin HTTP layer. Reads params, calls the service, shapes the response.                                                                         |
| Payment service           | `payment.service.ts`                      | Business rules: `initiateCheckout`, `closeCheckoutForOrder`, `getPaymentStatus`, `processStripeWebhook`, `applyPaidSession`.                   |
| Stripe wrapper            | `stripe.service.ts`                       | The only file that talks to Stripe: create, retrieve, expire a session, verify webhook signature.                                              |
| Payment repository        | `payment.repository.ts`                   | `createPendingPayment`, `findPaymentByOrderId`, `finalizePaymentAndStockAtomic`, `recordReconciliationEvent`.                                  |
| Order module              | `order.service.ts`, `order.repository.ts` | Creates the order and reserves stock; cancels; `expireOrderAndReleaseStock`; `findExpiredPendingOrders`.                                       |
| Timing constants          | `payment.constants.ts`                    | The 30/5/1 minute rules and the 2 minute sweeper grace.                                                                                        |
| Expiry sweeper            | `order-expiry.service.ts`                 | `expireStaleOrders`: releases abandoned reservations after asking Stripe.                                                                      |
| Outbox publisher          | `src/common/queue/outbox.service.ts`      | `flushOutboxBatch`: moves committed `OutboxEvent` rows to BullMQ.                                                                              |
| Queue                     | `bullmqQueue.service.ts`                  | Publishes to the `ecommerce-events` queue (4 attempts, exponential backoff).                                                                   |
| Worker process            | `src/workers/email.worker.ts`             | Runs three jobs: email consumer, outbox poller (3 s), expiry sweeper (60 s).                                                                   |
| PostgreSQL via Prisma     | `prisma/schema.prisma`                    | `Order`, `OrderItem`, `Payment`, `PaymentEvent`, `Inventory`, `OutboxEvent`.                                                                   |
| Stripe                    | external                                  | Hosts the payment page, signs and sends webhooks.                                                                                              |

### 3.2 Component diagram

```mermaid
flowchart LR
  FE[Frontend client]
  ST[Stripe]
  subgraph API[API process]
    APP[app.ts<br/>express.raw + routers]
    PC[payment.controller]
    PS[payment.service]
    SS[stripe.service]
    PR[payment.repository]
    OR[order.repository]
  end
  DB[(PostgreSQL)]
  subgraph WK[Worker process: email.worker.ts]
    SW[expireStaleOrders]
    OB[flushOutboxBatch]
    EW[Email Worker]
  end
  RQ[(Redis / BullMQ<br/>ecommerce-events)]

  FE -->|checkout, status| APP
  ST -->|signed webhook| APP
  APP --> PC --> PS
  PS --> SS --> ST
  PS --> PR --> DB
  PS --> OR --> DB
  SW --> SS
  SW --> PS
  SW --> OR
  OB --> DB
  OB --> RQ
  RQ --> EW
```

---

## 4. Important concepts and terminology

Plain-language first: **Stripe Checkout** is a payment page hosted by Stripe. Our server never sees card numbers. We ask Stripe for a "session" (one payment attempt) and send the customer to its URL. Afterwards Stripe tells our server what happened by calling a **webhook** (an HTTP callback).

| Term                            | Meaning in this project                                                                                                                                                        |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Reservation                     | When an order is created, stock moves from `Inventory.availableQuantity` to `reservedQuantity`. `Order.expiresAt` = creation time + 60 minutes (`createOrderWithReservation`). |
| `PENDING_PAYMENT`               | Order status meaning "stock is reserved, not paid yet".                                                                                                                        |
| Checkout session                | A Stripe object (`cs_...`). Stored in `Payment.stripeSessionId`. Statuses used: `open`, `complete`, `expired`.                                                                 |
| `payment_status` (Stripe)       | `paid` means money captured. Anything else on a completed session is treated as "not paid yet".                                                                                |
| Payment intent                  | Stripe's object for the actual charge. Stored in `Payment.stripePaymentIntentId` when payment completes.                                                                       |
| Webhook event id                | Stripe's unique id for one event delivery (`evt_...`). Stored in `PaymentEvent.providerEventId` (unique) for idempotency.                                                      |
| Synthetic event id              | Our own id used when a non-webhook path applies a payment: `checkout-reconcile:<sessionId>`, `cancel-reconcile:<sessionId>`, `sweeper-reconcile:<sessionId>`.                  |
| Idempotent                      | Doing the same operation twice has the same effect as doing it once.                                                                                                           |
| Reconciliation                  | Manual follow-up for money that was captured but could not be applied. Stored as `PaymentEvent.processingStatus = NEEDS_RECONCILIATION`.                                       |
| Transactional outbox            | Write the "event to publish" in the same DB transaction as the data change; a separate process publishes it later. Table: `OutboxEvent`.                                       |
| `sourceId`                      | Unique key on `OutboxEvent`. For payments: `payment:<orderId>:confirmed`.                                                                                                      |
| Optimistic / conditional update | `updateMany` with a `WHERE status = 'PENDING_PAYMENT'`. If another request changed the row first, 0 rows update and we notice.                                                 |
| Sweeper                         | `expireStaleOrders`, runs every 60 s in the worker.                                                                                                                            |
| Grace period                    | `EXPIRY_GRACE_MINUTES = 2`. Sweeper only touches orders whose `expiresAt` is older than now minus 2 minutes.                                                                   |
| Minor unit                      | Stripe amounts are integers in cents. The code multiplies by 100.                                                                                                              |

### Status values

| Entity                          | Values (from `schema.prisma`)                                                                                                                 |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `OrderStatus`                   | `PENDING_PAYMENT`, `PAID`, `CANCELLED`, `EXPIRED`                                                                                             |
| `PaymentStatus`                 | `PENDING`, `COMPLETED`, `FAILED`                                                                                                              |
| `PaymentEvent.processingStatus` | `SUCCESS`, `SKIPPED_ALREADY_PAID`, `NEEDS_RECONCILIATION` (a plain string column; the values are documented in a schema comment, not an enum) |

### The timing rules (`payment.constants.ts`)

```text
created ──── checkout allowed ────┤ Stripe session ends ┤ reservation ends ┤ sweeper may act
                                  (expiresAt - 5 min)    (expiresAt)        (expiresAt + 2 min)
```

- `STRIPE_MIN_SESSION_MINUTES = 30`: Stripe rejects a session shorter than 30 minutes.
- `SESSION_END_BUFFER_MINUTES = 5`: our session ends 5 minutes before the reservation.
- `CHECKOUT_SAFETY_MINUTES = 1`: slack for clock skew.
- `MIN_RESERVATION_MINUTES_FOR_CHECKOUT = 30 + 5 + 1 = 36`. With a 60 minute reservation, checkout must start within the first 24 minutes.

Why: the Stripe session must end before the reservation, so a customer can never pay for stock that has already been released (confirmed by the comment in `payment.constants.ts`).

---

## 5. End-to-end flow

### 5.0 Overview of stages

| #   | Stage                                 | Entry point                         |
| --- | ------------------------------------- | ----------------------------------- |
| 1   | Create order and reserve stock        | `POST /orders`                      |
| 2   | Start checkout                        | `POST /orders/:id/checkout`         |
| 3   | Customer pays on Stripe               | Stripe-hosted page                  |
| 4   | Receive and verify the webhook        | `POST /webhooks/stripe`             |
| 5   | Apply the paid session atomically     | `finalizePaymentAndStockAtomic`     |
| 6   | Publish the confirmation email        | outbox poller, BullMQ, email worker |
| 7   | Client reads the trusted status       | `GET /orders/:id/payment`           |
| 8   | Unpaid, cancelled and abandoned paths | webhook, `cancelOrder`, sweeper     |

### 5.1 Main success path (sequence)

```mermaid
sequenceDiagram
  autonumber
  participant C as Customer / Frontend
  participant API as Express API
  participant DB as PostgreSQL
  participant S as Stripe
  participant W as Worker
  participant Q as BullMQ

  C->>API: POST /orders
  API->>DB: tx: reserve stock, create order, ORDER_CREATED outbox
  C->>API: POST /orders/:id/checkout (JWT)
  API->>DB: load order, latest payment
  API->>S: sessions.create (idempotencyKey checkout:orderId)
  S-->>API: session id + url
  API->>DB: upsert Payment PENDING
  API-->>C: checkoutUrl, sessionId
  C->>S: pays on hosted page
  S->>API: POST /webhooks/stripe (signed)
  API->>API: verify signature on raw body
  API->>DB: tx: event row, checks, order PAID, stock, payment COMPLETED, outbox
  API-->>S: 200 received
  W->>DB: flushOutboxBatch reads unpublished rows
  W->>Q: add PAYMENT_CONFIRMED (jobId = outbox id)
  Q->>W: email job processed
  C->>API: GET /orders/:id/payment
  API-->>C: PAID / COMPLETED
```

### Stage 1. Create the order and reserve stock

- **Trigger:** `POST /orders` (authenticated; `order.routes.ts`, validated by `validateCreateOrder`).
- **Handler:** `createOrderHandler` → `createOrder` → `createOrderWithReservation` (`order.repository.ts`).
- **Input:** `{ items: [{ productId, quantity }] }`.
- **What it does, in one transaction:**
  1. Loads each product with its inventory. Rejects with 404 if missing, 400 if not `ACTIVE`, 409 if inventory is missing, 400 if currencies are mixed.
  2. Fast check `availableQuantity >= quantity` (friendly error).
  3. Real guard: `inventory.updateMany` with `WHERE availableQuantity >= quantity`, then `availableQuantity -= q`, `reservedQuantity += q`. Zero rows updated means another buyer won the race, so 409.
  4. Prices come from the database `product.price`, never from the client.
  5. Creates the `Order` (`PENDING_PAYMENT`, `expiresAt = now + 60 min`) with items, and an `ORDER_CREATED` outbox row (`sourceId = order:<id>:created`).
- **Failure:** any error rolls everything back (stock included).
- **After commit:** `invalidateProductCaches` clears product cache keys. Redis errors are swallowed by `CacheService`.

### Stage 2. Start checkout

- **Trigger:** `POST /api/v1/orders/:id/checkout` with `Authorization: Bearer <jwt>`.
- **Handler:** `checkoutHandler` reads `userId` (`user.userId || user.sub`) and `user.email`, then calls `initiateCheckout(orderId, userId, userEmail)`.
- **Checks, in this order:**

| #   | Check                                                                                | Failure                                                      |
| --- | ------------------------------------------------------------------------------------ | ------------------------------------------------------------ |
| 1   | Order exists                                                                         | 404 `NotFoundError`                                          |
| 2   | `order.userId === userId`                                                            | 403 `ForbiddenError`                                         |
| 3   | `order.status === "PENDING_PAYMENT"`                                                 | 400 `BadRequestError`                                        |
| 4   | If a `PENDING` payment with a session exists, ask Stripe for the session (see below) | various                                                      |
| 5   | `expiresAt > now + 36 min`                                                           | 409 `ConflictError` "Not enough reservation time remains..." |

- **Branch at check 4 (existing pending session):**

| Stripe session state                                 | What the code does                                                                                                           |
| ---------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `open` and has `url`                                 | Returns the same `checkoutUrl` (reuse). Done. This is why double-clicks do not create two sessions.                          |
| `complete`                                           | Calls `applyPaidSession` with synthetic id `checkout-reconcile:<sessionId>`, then throws 409 "Payment ... already received". |
| `open` without url, or any other non-`expired` state | 409 "temporarily unavailable"; stock is not released.                                                                        |
| `expired`                                            | `expireOrderAndReleaseStock`, then 409 "Checkout session expired and the order was released; create a new order".            |

- **Create session (`createStripeCheckoutSession`):**
  - `mode: "payment"`, `allowed_payment_method_types: ["card"]`.
  - `client_reference_id` and `metadata.orderId` both hold the order id (the webhook later requires them to match). `metadata.userId` is also set.
  - `line_items` built from DB product names and `Math.round(unitPrice * 100)`.
  - `expires_at = (order.expiresAt - 5 min)` in Unix seconds.
  - `success_url` / `cancel_url` point to `PUBLIC_BASE_URL/checkout/return?...`.
  - Stripe request option `idempotencyKey: "checkout:<orderId>"`.
  - If Stripe returns no URL: `AppError` 502 `PAYMENTS_UNAVAILABLE`.
- **Store:** `createPendingPayment` does an `upsert` on `stripeSessionId` with `update: {}`, so a repeat never resets a completed payment.
- **Returns (HTTP 200):**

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

- **Missing Stripe config:** `getStripe()` throws `AppError` 503 `PAYMENTS_UNAVAILABLE` if `STRIPE_SECRET_KEY` is missing or contains "placeholder". The rest of the app still boots (Stripe client is created lazily).

### Stage 3. Customer pays on Stripe

- Happens entirely on Stripe's page. Our code is not involved.
- Afterwards the browser goes to `success_url` or `cancel_url`, which is `GET /checkout/return` in `app.ts`. That page is static HTML that explicitly says it does **not** confirm payment.

> **Correct this misconception if you hold it:** the success redirect does not mark an order paid. Only the signed webhook (or a reconcile path that reads Stripe directly) does.

### Stage 4. Receive and verify the webhook

- **Trigger:** Stripe calls `POST /api/v1/webhooks/stripe` (also `/v1/webhooks/stripe`).
- **Body parsing (`app.ts`):** `express.raw({ type: "application/json", limit: "256kb" })` is mounted on both webhook paths **before** the JSON parser. The JSON and urlencoded parsers skip any URL containing `/webhooks/stripe`. Reason: Stripe signs the exact bytes, and re-serialised JSON would break the signature.
- **No JWT** on this route. Authenticity comes from the `stripe-signature` header.
- **Handler:** `stripeWebhookHandler` → `processStripeWebhook(rawBody, signature)`.
- **Verification (`constructStripeEvent`):**

| Condition                                        | Result                                 |
| ------------------------------------------------ | -------------------------------------- |
| Body is not a Buffer, or signature empty         | 401 `UnauthorizedError`                |
| `STRIPE_WEBHOOK_SECRET` missing or "placeholder" | 503 `PAYMENTS_UNAVAILABLE`             |
| `stripe.webhooks.constructEvent` throws          | 401 "Invalid Stripe webhook signature" |

- **Routing by event type:**

| Event type                                                               | Set                    | Action                                               |
| ------------------------------------------------------------------------ | ---------------------- | ---------------------------------------------------- |
| `checkout.session.completed`, `checkout.session.async_payment_succeeded` | `PAID_EVENTS`          | `applyPaidSession`                                   |
| `checkout.session.expired`, `checkout.session.async_payment_failed`      | `UNPAID_CLOSED_EVENTS` | `handleSessionClosedUnpaid`                          |
| anything else                                                            | none                   | Return `{ processed: true, ignoredType }` (HTTP 200) |

- Also checks `session.object === "checkout.session"`, else 400.
- **Response:** `200 { "received": true, "result": { ... } }`.

### Stage 5. Apply the paid session

Two layers: `applyPaidSession` (service, decisions) and `finalizePaymentAndStockAtomic` (repository, one DB transaction).

**`applyPaidSession` pre-checks**

1. If `session.payment_status !== "paid"` → returns `{ processed: true, awaitingPayment: true }` and changes nothing.
2. `requireMatchingOrderId`: `metadata.orderId` must exist and equal `client_reference_id`, else 400.
3. `amount_total` and `currency` must be present, else 400.

**`finalizePaymentAndStockAtomic` (one `prisma.$transaction`)**

| Step | What happens                                                                                                                                                                                                     | If it fails                                        |
| ---- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| 1    | Insert `PaymentEvent` (`providerEventId` unique, status `SUCCESS`).                                                                                                                                              | Duplicate id raises Prisma `P2002`; see Section 7. |
| 2    | Load `Payment` by `stripeSessionId`. It must exist, match `orderId`, and have `provider = STRIPE`.                                                                                                               | `ConflictError` 409 (transient; Stripe retries).   |
| 3    | Load `Order` with items.                                                                                                                                                                                         | `NotFoundError`.                                   |
| 4    | Money check: order currency, payment currency and Stripe currency agree (case-insensitive); `payment.amount == order.totalAmount`; `order.totalAmount * 100 == amount_total`. Uses `Prisma.Decimal`, not floats. | `ReconciliationRequiredError`.                     |
| 5    | If `order.status === "PAID"`: set the event row to `SKIPPED_ALREADY_PAID`, return `alreadyProcessed: true`. Stock untouched.                                                                                     | n/a                                                |
| 6    | If status is not `PENDING_PAYMENT` (cancelled or expired): `ReconciliationRequiredError`.                                                                                                                        |                                                    |
| 7    | `order.updateMany WHERE id AND status = PENDING_PAYMENT` set `PAID`. `count !== 1` means someone else changed it.                                                                                                | `ConflictError` (retryable).                       |
| 8    | For each item: `inventory.updateMany WHERE reservedQuantity >= quantity`, `reservedQuantity -= quantity`. `count !== 1` means counters are inconsistent.                                                         | `ReconciliationRequiredError`.                     |
| 9    | `Payment` set `COMPLETED`, save `stripePaymentIntentId` if it is a string.                                                                                                                                       |                                                    |
| 10   | Insert `OutboxEvent` `PAYMENT_CONFIRMED`, `sourceId = payment:<orderId>:confirmed`, payload `{ orderId, paymentId, amount, currency }`.                                                                          |                                                    |

Important detail: a payment that arrives **after** `expiresAt` is still accepted, as long as the order is still `PENDING_PAYMENT`. Only the sweeper releases a reservation, and it asks Stripe first (confirmed by the code comment and the test "accepts a payment that arrives after expiresAt while stock is still reserved").

Note that `availableQuantity` is **not** changed here. It was already reduced in Stage 1. Payment only removes the reservation.

**Outcomes returned by `applyPaidSession`:**

| Return value                                               | Meaning                                                                  |
| ---------------------------------------------------------- | ------------------------------------------------------------------------ |
| `{ processed: true, duplicate: false }`                    | Newly applied                                                            |
| `{ processed: true, duplicate: true }`                     | Already applied (same event id, or order already paid)                   |
| `{ processed: true, awaitingPayment: true }`               | Session complete but not `paid`                                          |
| `{ processed: false, needsReconciliation: true, orderId }` | Money captured, cannot be applied; recorded for a human. Still HTTP 200. |

### Stage 6. Confirmation email (outbox → queue → worker)

1. `email.worker.ts` runs `flushOutboxBatch()` every 3 seconds. A flag `pollInProgress` stops overlapping runs.
2. `flushOutboxBatch(limit = 25)` reads `OutboxEvent` where `publishedAt IS NULL`, oldest first.
3. For each row it calls `bullMqQueueService.publish(eventType, payload, event.id)`. The row id is the BullMQ `jobId`, so BullMQ ignores a duplicate add.
4. On success it sets `publishedAt`, `attempts + 1`, `lastError = null`.
5. On failure it increments `attempts`, stores `lastError` (200 chars), logs, and **stops the batch**. The row stays unpublished and is retried at the next poll.
6. BullMQ jobs use `attempts: 4` with exponential backoff (1 s base). Finished jobs are trimmed to 500.
7. The email `Worker` (concurrency 3) in `processEmailJob` finds the recipient (payload `email`, else `userId`, else the order's user), maps the job name (`PAYMENT_CONFIRMED`) to a subject "Your payment was confirmed", and calls `deliver`.
8. `deliver` has two transports (`EMAIL_TRANSPORT`): `log` (simulated; throws in production) and `webhook` (POST to `EMAIL_API_URL` with a Bearer key, `idempotency-key` header = job id, 10 s timeout).

### Stage 7. Client reads the trusted status

- `GET /orders/:id/payment` (`authenticate`) → `getPaymentStatus`.
- Allowed for the order owner or any user with role `ADMIN`; otherwise 403. 404 if the order doesn't exist.
- Example response `data`:

```json
{
  "orderId": "b3f1...",
  "orderStatus": "PAID",
  "totalAmount": "49.98",
  "currency": "USD",
  "paymentStatus": "COMPLETED",
  "paymentDetails": {
    "id": "9c2e...",
    "status": "COMPLETED",
    "createdAt": "2026-11-07T10:00:00.000Z"
  }
}
```

- If checkout was never started, `paymentStatus` is `"NONE"` and `paymentDetails` is `null`.

### Stage 8. Branches: unpaid, cancelled, abandoned

#### 8a. Session ended unpaid (webhook)

`expired` or `async_payment_failed` → `handleSessionClosedUnpaid` → `expireOrderAndReleaseStock(orderId)`:

- Conditional update `PENDING_PAYMENT → EXPIRED`. If 0 rows changed, returns `{ expired: false }` (no-op).
- Releases reserved stock back to `availableQuantity`, marks `PENDING` payments `FAILED`.
- Response data: `{ processed: true, orderExpired: true|false }`.
- Idempotency here comes from the conditional update. No `PaymentEvent` row is written for this path (Not confirmed that a row is expected; the code simply doesn't write one).

#### 8b. User cancels (`POST /orders/:id/cancel`)

`cancelOrder` (`order.service.ts`):

1. Owner/ADMIN check first, so nobody can close another user's Stripe session.
2. If order is `PENDING_PAYMENT`, `closeCheckoutForOrder` runs: if a `PENDING` payment with a session exists, it calls `expireCheckoutSession`.
   - Session still `open` → 409 (stock not released).
   - Session `complete` → `applyPaidSession` (`cancel-reconcile:<id>`), then 409 "already paid".
   - Otherwise `checkoutClosed: true`.
3. `cancelOrderAndReleaseStock` runs a transaction: re-checks owner and status, refuses with 409 if a `PENDING` payment exists and `checkoutClosed` was not proven, conditional update to `CANCELLED`, releases stock, marks pending payments `FAILED`.
4. Product caches are invalidated.

#### 8c. Abandoned order (sweeper)

`expireStaleOrders` (every 60 s and once at worker start). Finds up to 50 `PENDING_PAYMENT` orders with `expiresAt < now - 2 min`, oldest first. For each order (independently, in a try/catch):

```mermaid
flowchart TD
  A[Overdue PENDING_PAYMENT order] --> B{Latest payment PENDING with session id?}
  B -- no --> E[expireOrderAndReleaseStock]
  B -- yes --> C[expireCheckoutSession: expire or re-read]
  C -->|Stripe unreachable| S1[throw, caught: skipped, retry next run]
  C -->|complete and paid| P[applyPaidSession sweeper-reconcile]
  P --> R1[recoveredPaid, or skipped if NEEDS_RECONCILIATION]
  C -->|complete not paid| S2[skipped: payment still settling]
  C -->|still open| S3[skipped: never release payable stock]
  C -->|expired| E
  E --> X[expired++ if this call won]
```

The golden rule in the file header: never release stock for an order the customer may have paid for.

---

## 6. Data and state changes

### 6.1 Records

| Table          | Key fields                                                                                                                     | Notes                                                                                                               |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------- |
| `Order`        | `id`, `userId`, `status`, `totalAmount` Decimal(10,2), `currency`, `expiresAt`                                                 | Indexes: `[userId, createdAt desc]`, `[status]`, `[status, expiresAt]` (sweeper). FK to user is `Restrict`.         |
| `OrderItem`    | `orderId`, `productId`, `quantity`, `unitPrice`, `lineTotal`                                                                   | Price snapshot at order time.                                                                                       |
| `Payment`      | `orderId`, `provider` ("STRIPE"), `stripeSessionId` (unique), `stripePaymentIntentId` (unique), `status`, `amount`, `currency` | FK to order is `Restrict` (financial history). An order can have several payments over time; code reads the latest. |
| `PaymentEvent` | `providerEventId` (unique), `eventType`, `processingStatus`, `orderId?`, `errorMessage?`                                       | Idempotency ledger and reconciliation queue. Index on `processingStatus`.                                           |
| `Inventory`    | `productId` (unique), `availableQuantity`, `reservedQuantity`                                                                  | Two counters, moved with conditional updates.                                                                       |
| `OutboxEvent`  | `sourceId` (unique), `eventType`, `payload` Json, `publishedAt?`, `attempts`, `lastError?`                                     | Index `[publishedAt, createdAt]`.                                                                                   |

### 6.2 Relationships

```mermaid
erDiagram
  User ||--o{ Order : places
  Order ||--|{ OrderItem : contains
  Order ||--o{ Payment : has
  Product ||--o| Inventory : stocked_in
  Product ||--o{ OrderItem : sold_as
  PaymentEvent }o..o| Order : "orderId (no FK)"
  OutboxEvent }o..o| Order : "payload only"
```

`PaymentEvent.orderId` is a plain optional string, not a foreign key (confirmed from `schema.prisma`).

### 6.3 Stock movement

| When                     | `availableQuantity` | `reservedQuantity` |
| ------------------------ | ------------------- | ------------------ |
| Order created            | −q                  | +q                 |
| Payment applied (`PAID`) | unchanged           | −q (a sale)        |
| Cancel or expire         | +q                  | −q                 |

### 6.4 Order state diagram

```mermaid
stateDiagram-v2
  [*] --> PENDING_PAYMENT: POST /orders
  PENDING_PAYMENT --> PAID: paid session applied
  PENDING_PAYMENT --> CANCELLED: cancelOrder, session closed
  PENDING_PAYMENT --> EXPIRED: session expired or failed, or sweeper
  PAID --> [*]
  CANCELLED --> [*]
  EXPIRED --> [*]
```

No transition out of `PAID`, `CANCELLED` or `EXPIRED` exists in the provided code (no refund flow; see Section 14).

### 6.5 Payment state diagram

```mermaid
stateDiagram-v2
  [*] --> PENDING: createPendingPayment
  PENDING --> COMPLETED: finalizePaymentAndStockAtomic
  PENDING --> FAILED: order cancelled or expired
```

### 6.6 PaymentEvent.processingStatus

| Value                  | Written by                                                        | Meaning                                                |
| ---------------------- | ----------------------------------------------------------------- | ------------------------------------------------------ |
| `SUCCESS`              | step 1 of the finalize transaction                                | Event applied.                                         |
| `SKIPPED_ALREADY_PAID` | same transaction, order was already `PAID`                        | A second success signal; stock untouched.              |
| `NEEDS_RECONCILIATION` | `recordReconciliationEvent` (outside the rolled-back transaction) | Operator must act. `errorMessage` is cut to 500 chars. |

---

## 7. Error handling and failure scenarios

How errors reach the client: services throw `AppError` subclasses; the global error handler in `app.ts` converts them to JSON using `statusCode` and `code`. Non-operational errors are logged in full and returned as a generic 500.

| Scenario                                                                | What the code does                                                                                                                                                              | HTTP result                                         |
| ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------- |
| Checkout: order missing, not owned, not pending                         | `NotFoundError`, `ForbiddenError`, `BadRequestError`                                                                                                                            | 404, 403, 400                                       |
| Checkout: less than 36 min of reservation left                          | `ConflictError`                                                                                                                                                                 | 409                                                 |
| Checkout clicked twice                                                  | Existing `open` session is reused; Stripe idempotency key also protects `create`                                                                                                | 200, same URL                                       |
| Process crashes after Stripe session created but before `Payment` saved | Retry calls Stripe with the same `idempotencyKey`, gets the same session, `upsert` stores it                                                                                    | **Inference** from the code comments; no test shown |
| Stripe key not configured                                               | `AppError` 503 `PAYMENTS_UNAVAILABLE`                                                                                                                                           | 503                                                 |
| Webhook without or with bad signature                                   | `UnauthorizedError`                                                                                                                                                             | 401                                                 |
| Webhook secret not configured                                           | `AppError`                                                                                                                                                                      | 503                                                 |
| Unhandled event type                                                    | Acknowledged and ignored                                                                                                                                                        | 200                                                 |
| **Duplicate webhook delivery**                                          | Step 1 insert fails with `P2002`; the `catch` re-reads the `PaymentEvent`; if it exists, returns `alreadyProcessed: true`. All work from the failed transaction is rolled back. | 200                                                 |
| Different event id, same order, already `PAID`                          | Step 5: marks `SKIPPED_ALREADY_PAID`, no stock change                                                                                                                           | 200                                                 |
| `P2002` for another reason (e.g. outbox `sourceId`)                     | Catch only treats it as a duplicate if the `PaymentEvent` exists; otherwise rethrows                                                                                            | 5xx, Stripe retries                                 |
| Amount or currency mismatch                                             | `ReconciliationRequiredError` → rollback → `recordReconciliationEvent` → log "PAYMENT NEEDS RECONCILIATION" → return `needsReconciliation`                                      | 200                                                 |
| Order already `CANCELLED`/`EXPIRED` when payment lands                  | Same reconciliation path                                                                                                                                                        | 200                                                 |
| Reserved inventory mismatch                                             | Same reconciliation path (whole transaction rolled back, order not marked paid)                                                                                                 | 200                                                 |
| Payment row missing or session not linked                               | `ConflictError` (treated as maybe transient)                                                                                                                                    | 409, Stripe retries                                 |
| Order changed during processing (`count !== 1`)                         | `ConflictError`                                                                                                                                                                 | 409, Stripe retries                                 |
| Database down or any unknown error                                      | Logged, rethrown                                                                                                                                                                | 5xx, Stripe retries                                 |
| Session metadata missing or mismatched                                  | `BadRequestError`                                                                                                                                                               | 400                                                 |
| Session complete but not paid                                           | Nothing changes                                                                                                                                                                 | 200                                                 |
| Stripe unreachable in the sweeper                                       | Order left alone, `skipped++`, retried next run                                                                                                                                 | none                                                |
| Stripe says session still `open` during cancel                          | 409, stock kept                                                                                                                                                                 | 409                                                 |
| Outbox publish fails (Redis down)                                       | `lastError` stored, batch stops, retried every 3 s                                                                                                                              | no user impact                                      |
| Email job fails                                                         | BullMQ retries up to 4 attempts with exponential backoff                                                                                                                        | no user impact                                      |

**Recovery for missed webhooks.** Three independent paths read Stripe directly and call `applyPaidSession`: `initiateCheckout` (`checkout-reconcile:`), `closeCheckoutForOrder` (`cancel-reconcile:`) and `expireStaleOrders` (`sweeper-reconcile:`).

**Reconciliation redelivery.** `recordReconciliationEvent` writes the event id in its own insert. A later redelivery then hits `P2002` in step 1 and is treated as a duplicate, so Stripe stops retrying and the case stays visible to operators. Find open cases with `processingStatus = 'NEEDS_RECONCILIATION'`.

**Not confirmed from the provided code:**

- Dead-letter handling: no dead-letter queue. After 4 failed attempts BullMQ keeps the failed job (`removeOnFail: 500`); nothing else processes it.
- Max retries or total retry window of Stripe webhooks: not defined in this code (Stripe-side behaviour).
- Automatic refunds: none. Refunds are manual.
- A process or alert that watches `NEEDS_RECONCILIATION` rows: Not confirmed.
- A failed outbox row never gets a retry cap: `flushOutboxBatch` keeps retrying forever and a poison row at the head of the queue blocks later rows, because the batch `break`s on error. This follows from the code; no cap or skip exists in the provided code.

---

## 8. Security and reliability

| Topic                            | What the code shows                                                                                                                                                                                                                                                      |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Authentication (customer routes) | `authenticate` verifies the JWT, then re-reads the user from DB: `DISABLED` users are rejected, roles refreshed each request. If the DB lookup fails, it falls back to token claims (logged as a warning).                                                               |
| Authorization                    | Ownership checks live in the service: `initiateCheckout` (owner only), `getPaymentStatus` (owner or `ADMIN`), `cancelOrder` (owner or `ADMIN`, checked before touching Stripe). The routes themselves only use `authenticate`.                                           |
| Webhook authenticity             | `stripe.webhooks.constructEvent` with `STRIPE_WEBHOOK_SECRET` over the raw body. Missing secret → 503, not "skip verification".                                                                                                                                          |
| Webhook body limit               | `256kb` on the raw parser.                                                                                                                                                                                                                                               |
| Price integrity                  | Prices come from the DB; the client sends only product ids and quantities. Stripe amount is re-compared with the stored total before applying.                                                                                                                           |
| Double-link check                | `metadata.orderId` must equal `client_reference_id`, and `Payment.stripeSessionId` must belong to that order.                                                                                                                                                            |
| Idempotency                      | (1) Stripe request key `checkout:<orderId>`. (2) `PaymentEvent.providerEventId` unique. (3) Conditional `updateMany` on order status. (4) `Payment.stripeSessionId` and `stripePaymentIntentId` unique. (5) Outbox `sourceId` unique and BullMQ `jobId` = outbox row id. |
| Concurrency                      | No explicit row locks. Conditional updates (`WHERE status = ...`, `WHERE reservedQuantity >= q`) decide a single winner.                                                                                                                                                 |
| Money correctness                | `Prisma.Decimal` for comparison; `Math.round(price * 100)` when creating Stripe amounts.                                                                                                                                                                                 |
| Card data                        | Never handled by this API: Stripe hosts the page and card-only methods are allowed.                                                                                                                                                                                      |
| Secrets                          | `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET` come from environment (`env.ts`, optional) and are not logged. The webhook-failure log message says the error text does not contain the secret (a code comment).                                                         |
| Stripe API version               | Pinned to the SDK's `Stripe.API_VERSION`.                                                                                                                                                                                                                                |
| Data retention                   | `Order → User` and `Payment → Order` foreign keys are `Restrict`, so financial records can't be deleted by cascade.                                                                                                                                                      |
| Card-only choice                 | Delayed payment methods are not enabled, so `completed` normally means `paid`. The code still handles `async_payment_*` events defensively.                                                                                                                              |
| Reliability                      | Transactional outbox keeps the API independent of Redis; worker restarts catch up (sweeper runs once on start).                                                                                                                                                          |

**Not confirmed from the provided code:**

- Rate limiting on the checkout, status or webhook routes (only `authRateLimit.ts` exists, and I did not see it used here).
- Webhook replay protection beyond Stripe's own signature timestamp tolerance (the SDK default is used; not configured here).
- IP allow-listing of Stripe.
- Encryption at rest and TLS: infrastructure, not in this code.
- `req.user as any` is used in the controllers, so there is no compile-time type safety on user fields.

---

## 9. Observability and testing

### Logging

- Structured logger (`src/common/logger.ts`). Calls pass an object of fields plus a message. I did not inspect the logging library itself. Every payment step logs ids (`orderId`, `userId`, `sessionId`, `eventId`).
- `requestIdMiddleware` and `requestLoggerMiddleware` give each request an id; the webhook handler logs `requestId`, whether a signature was present, and body size.
- The `error` log "PAYMENT NEEDS RECONCILIATION: ..." is the key signal for operators.
- Sweeper logs a summary `{ expired, recoveredPaid, skipped }` per run when orders were found.
- Worker logs `completed` and `failed` events for email jobs.

**Not confirmed from the provided code:** metrics, distributed tracing, alert rules, dashboards.

### Tests (`src/tests/payments.integration.test.ts`, run with `npm test` → `tsx --test src/tests/*.test.ts`)

| Test                       | Covers                                                           |
| -------------------------- | ---------------------------------------------------------------- |
| payment timing rules       | 36 min minimum and 5 min buffer constants                        |
| wrong secret               | webhook signature rejected                                       |
| marks order PAID           | PAID, stock conversion, email queued                             |
| redelivered / second event | idempotency, no double stock change                              |
| payment after `expiresAt`  | late payment accepted while reserved                             |
| amount mismatch            | reconciliation row, 200, nothing changed                         |
| order already expired      | reconciliation                                                   |
| completed but unpaid       | no change                                                        |
| session expires unpaid     | order `EXPIRED`, stock released                                  |
| unrelated event type       | acknowledged and ignored                                         |
| sweeper batch              | paid / expired / open / Stripe down / no-checkout cases together |
| sweeper grace period       | orders within 2 min untouched                                    |
| cancel during checkout     | blocked until Stripe session closed                              |

`commerce.integration.test.ts` also covers: unsigned webhook rejected, last item under concurrent requests, other user can't read an order, stock released exactly once on cancel.

Tests that need the database skip themselves when PostgreSQL is unreachable (`dbAvailable` check), so a CI run without a DB can show green without testing these. The test environment bypasses Redis (`NODE_ENV === "test"` in `BullMqQueueService`).

**Gaps visible from the code:**

- No test seen for `initiateCheckout` branches (reuse of open session, `complete` reconcile, `expired` release, 36-minute rule) or for `GET /orders/:id/payment` access control. Not confirmed that they exist elsewhere.
- No test of the outbox publisher failing, or of the email worker.
- No test of `ReconciliationRequiredError` from inventory mismatch (the amount mismatch and expired-order cases are covered).
- No load or concurrent-webhook test (same event delivered at once).

---

## 10. Important design decisions and trade-offs

| Decision                                                 | Likely benefit                                                                          | Trade-off or interview follow-up                                                           | Source of rationale                              |
| -------------------------------------------------------- | --------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ | ------------------------------------------------ |
| Stripe Checkout (hosted page)                            | No card data on our servers, less PCI scope                                             | Less UI control; redirect-based                                                            | Inference (comments say "hosted")                |
| Webhook is the source of truth, not the redirect         | Browser redirect can be faked or never happen                                           | Client must poll `GET /orders/:id/payment`                                                 | **Confirmed** (comments in `app.ts`, controller) |
| Raw body for the webhook                                 | Signature is over exact bytes                                                           | Route ordering in `app.ts` matters; fragile if someone adds a global parser                | **Confirmed**                                    |
| Reserve stock at order time (`available → reserved`)     | Customer can't lose the item while paying                                               | Abandoned orders hold stock until expiry; needs a sweeper                                  | **Confirmed**                                    |
| Stripe session ends 5 min before reservation             | Nobody can pay for released stock                                                       | Customers can only start checkout in the first 24 of 60 minutes                            | **Confirmed** (`payment.constants.ts`)           |
| Conditional updates instead of row locks                 | Simple, no lock waits, one winner per race                                              | Needs careful `WHERE` clauses; losers must handle `count === 0`                            | **Confirmed** (comments say "optimistic lock")   |
| Idempotency by event id in the same transaction          | Duplicate delivery can't double-apply                                                   | Duplicate detection relies on catching a DB error (`P2002`)                                | **Confirmed**                                    |
| Reconciliation: record and return 200 instead of failing | Retrying will never fix a mismatch; avoids days of retries                              | Needs a human process; money is held until someone acts                                    | **Confirmed** (code comment)                     |
| Transactional outbox                                     | Email can't be lost or sent for a rolled-back payment; API doesn't need Redis to commit | Extra table, polling every 3 s, at-least-once delivery, consumers must tolerate duplicates | **Confirmed**                                    |
| Multiple recovery paths (checkout, cancel, sweeper)      | Missed webhook is healed without waiting                                                | More code paths calling `applyPaidSession`, relying on its idempotency                     | **Confirmed**                                    |
| Card-only payments                                       | `completed` means paid; simpler timing                                                  | Can't offer bank debits without new rules                                                  | **Confirmed** (comment)                          |
| Amounts assume two-decimal currencies                    | Simple `×100`                                                                           | JPY etc. need a code change                                                                | **Confirmed** (README note)                      |

Alternatives an interviewer may raise: Stripe `PaymentIntent` + Elements; a message-broker consumer for webhooks instead of processing inline; pessimistic locking (`SELECT ... FOR UPDATE`); a dead-letter queue; Debezium/CDC instead of outbox polling; a scheduled Stripe-vs-DB reconciliation report (the README lists this as not done).

---

## 11. Code map

| File                                                             | Function / class / config                                                                                              | Responsibility in this flow                                  |
| ---------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| `src/app.ts`                                                     | `express.raw` mounts, JSON-parser bypass, router mounts, `/checkout/return`, error handler                             | Make the webhook body raw, expose routes, return JSON errors |
| `src/modules/payments/payment.routes.ts`                         | router                                                                                                                 | The three payment routes                                     |
| `src/modules/payments/payment.controller.ts`                     | `checkoutHandler`, `getPaymentStatusHandler`, `stripeWebhookHandler`                                                   | HTTP in/out                                                  |
| `src/modules/payments/payment.service.ts`                        | `initiateCheckout`                                                                                                     | Validate and create or reuse a session                       |
|                                                                  | `closeCheckoutForOrder`                                                                                                | Make a session unpayable before cancel                       |
|                                                                  | `getPaymentStatus`                                                                                                     | Trusted status read                                          |
|                                                                  | `processStripeWebhook`                                                                                                 | Verify and route events                                      |
|                                                                  | `applyPaidSession`                                                                                                     | Decide and apply a paid session; handle reconciliation       |
|                                                                  | `handleSessionClosedUnpaid`                                                                                            | Expire order on unpaid close                                 |
|                                                                  | `requireMatchingOrderId`                                                                                               | Metadata and reference must agree                            |
| `src/modules/payments/stripe.service.ts`                         | `getStripe`, `createStripeCheckoutSession`, `retrieveCheckoutSession`, `expireCheckoutSession`, `constructStripeEvent` | All Stripe API calls and signature verification              |
| `src/modules/payments/payment.repository.ts`                     | `createPendingPayment`                                                                                                 | Upsert `PENDING` payment                                     |
|                                                                  | `findPaymentByOrderId`                                                                                                 | Latest payment                                               |
|                                                                  | `finalizePaymentAndStockAtomic`                                                                                        | The core transaction                                         |
|                                                                  | `recordReconciliationEvent`                                                                                            | Durable `NEEDS_RECONCILIATION` row                           |
| `src/modules/payments/payment.constants.ts`                      | `MIN_RESERVATION_MINUTES_FOR_CHECKOUT`, `EXPIRY_GRACE_MINUTES`, `stripeSessionEndsAt`                                  | Timing rules                                                 |
| `src/modules/payments/order-expiry.service.ts`                   | `expireStaleOrders`                                                                                                    | Sweeper                                                      |
| `src/modules/orders/order.repository.ts`                         | `createOrderWithReservation`                                                                                           | Reserve stock, create order                                  |
|                                                                  | `cancelOrderAndReleaseStock`                                                                                           | Cancel transaction                                           |
|                                                                  | `expireOrderAndReleaseStock`                                                                                           | Expire transaction                                           |
|                                                                  | `findExpiredPendingOrders`                                                                                             | Sweeper query                                                |
|                                                                  | `releaseReservedStock` (private)                                                                                       | Reserved → available                                         |
| `src/modules/orders/order.service.ts`                            | `createOrder`, `cancelOrder`, `invalidateProductCaches`                                                                | Order rules, Stripe close before cancel, cache clearing      |
| `src/common/queue/outbox.service.ts`                             | `flushOutboxBatch`                                                                                                     | Outbox to queue                                              |
| `src/common/queue/bullmqQueue.service.ts`                        | `BullMqQueueService.publish`, `redisQueueConnection`                                                                   | Enqueue with retries                                         |
| `src/workers/email.worker.ts`                                    | `emailWorker`, `processEmailJob`, `deliver`, intervals                                                                 | Email, outbox poll, sweep                                    |
| `src/middlewares/auth.ts`                                        | `authenticate`                                                                                                         | JWT and DB-fresh roles                                       |
| `src/errors/AppError.ts`                                         | `ConflictError`, `ReconciliationRequiredError`, etc.                                                                   | Error types and status codes                                 |
| `src/config/env.ts`                                              | `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `PUBLIC_BASE_URL`, `EMAIL_*`                                             | Configuration                                                |
| `prisma/schema.prisma`                                           | `Order`, `Payment`, `PaymentEvent`, `Inventory`, `OutboxEvent`                                                         | Data model                                                   |
| `prisma/migrations/20261106120000_payments_production_hardening` | migration                                                                                                              | `Restrict` FKs, `PaymentEvent` columns, sweeper index        |
| `src/tests/payments.integration.test.ts`                         | test suites                                                                                                            | Webhook, sweeper, cancel tests                               |
| `src/modules/payments/README.md`                                 | module notes                                                                                                           | Author's own walkthrough and known gaps                      |

---

## 12. Interview questions and answers

> Rule: do not claim ownership of anything below unless true. Use **[add your exact contribution]**.

### Q1. Walk me through the payment flow.

**Say:** "The order is created first and stock is reserved for 60 minutes. Checkout creates a Stripe Checkout session and stores a `PENDING` payment. The customer pays on Stripe. Stripe sends a signed webhook. We verify it on the raw body, then run one transaction: event idempotency row, money check, order to `PAID` with a conditional update, reserved stock converted to a sale, payment `COMPLETED`, and an outbox event. A worker sends the email."
**Follow-ups:** Why not trust the redirect? What if the webhook never arrives?
**Mention:** `initiateCheckout`, `processStripeWebhook`, `finalizePaymentAndStockAtomic`.

### Q2. Which parts did you build?

**Say:** "[add your exact contribution]". I can explain every part of it in detail, including the parts I didn't write."
**Warning:** I don't know what you personally built. Fill this in honestly.

### Q3. How do you handle duplicate webhooks?

**Say:** "Stripe delivers at least once. The first step of the transaction inserts the event id into `PaymentEvent`, which has a unique index. A duplicate throws `P2002`, the transaction rolls back, and we catch it, confirm the event exists, and return success as a duplicate. A different event for an already-paid order is caught by the order status check and marked `SKIPPED_ALREADY_PAID`."
**Follow-up:** What if `P2002` comes from something else? → The catch only accepts it if the `PaymentEvent` row exists; otherwise it rethrows.

### Q4. How do you prevent overselling?

**Say:** "Order creation uses `updateMany` with `WHERE availableQuantity >= quantity`. If another request took the stock, zero rows match and we throw 409. The read before it is just for a nicer message."
**Follow-up:** Why not `SELECT FOR UPDATE`? → Conditional update gives a single winner without holding locks; trade-off is you must handle `count === 0`.

### Q5. What if the customer pays but the webhook is lost?

**Say:** "Three paths read Stripe directly: a new checkout request, a cancel request, and the sweeper every 60 seconds. Each calls `applyPaidSession` with a synthetic event id. It is idempotent, so applying twice is safe."
**Warning:** The code does not schedule a daily full Stripe-vs-DB audit.

### Q6. What if the amount doesn't match, or the order was already expired?

**Say:** "Retrying can't fix it, so we throw `ReconciliationRequiredError`. The transaction rolls back, we write a `NEEDS_RECONCILIATION` event outside it, log an error and return 200. An operator refunds or fixes it."
**Follow-up:** Who watches those rows? → Not confirmed from the provided code. Say that clearly.

### Q7. Why return 200 for a failure?

**Say:** "Stripe retries non-2xx. For permanent problems retries are noise. The durable row is the work item. For possibly transient problems (DB down, state race) we throw, so Stripe retries."

### Q8. Why a transactional outbox?

**Say:** "Publishing to Redis inside the payment flow could commit the payment but lose the email, or send an email for a rolled-back payment. Writing an `OutboxEvent` in the same transaction guarantees both or neither. A worker polls every 3 seconds and publishes with the row id as the BullMQ `jobId`."
**Follow-ups:** Delivery guarantee? At-least-once. Ordering? The batch stops on first error, which preserves order but a stuck row blocks the rest (my reading of the code).

### Q9. Why must the webhook use the raw body?

**Say:** "The signature is an HMAC over the exact bytes. If `express.json()` parses and we re-serialise, the bytes differ and verification fails. So `express.raw` is mounted first and the JSON parsers skip that path."

### Q10. Security of the flow?

**Say:** "Customer routes use JWT with DB-refreshed status and roles. Ownership is checked in the service. The webhook is authenticated by signature. Prices come from the DB. Amount and currency are verified against the order. Session order id must match in two places. Card data never touches our server."
**Warning:** Rate limiting on these routes is not confirmed.

### Q11. How would it scale?

**Say (grounded):** "State is in PostgreSQL and every mutation is conditional, so multiple API instances and multiple workers are safe; the sweeper comment states it is safe across several workers."
**Not confirmed:** actual load numbers, deployment topology (see `docs/operations/aws-deployment.md` for the project's notes).
**Likely concerns:** the 3 s outbox polling with `limit = 25`; sweeper handles 50 orders per minute; both are simple constants.

### Q12. Biggest weaknesses?

**Say:** "No refund flow, manual reconciliation, no dead-letter queue for failed emails, a single bad outbox row blocks the queue, no metrics or alerts in code, and product cache can show old stock for up to 60 seconds after an order expires."
**Source:** The cache and refund gaps are listed in `src/modules/payments/README.md`; the outbox head-of-line blocking is my reading of `flushOutboxBatch`.

### Q13. How is it tested?

**Say:** "Integration tests cover webhook signature, success, duplicates, late payment, amount mismatch, expired order, unpaid session, ignored events, the sweeper across all Stripe states, and cancel-during-checkout. They skip if PostgreSQL isn't available."
**Gap to admit:** checkout-branch and status-endpoint tests were not seen.

### Q14. Trade-offs of checkout timing?

**Say:** "The session must end before the reservation, Stripe needs at least 30 minutes, so we need 36 minutes left. With a 60-minute reservation, users must start checkout within 24 minutes."

### Q15. Why does a payment after `expiresAt` still work?

**Say:** "Only the sweeper releases stock, and it waits 2 minutes and asks Stripe first. If the order is still `PENDING_PAYMENT`, the stock is still reserved, so applying the payment is safe."

---

## 13. Complete revision kit

### A. One-page flow recap

1. **Create order:** `createOrderWithReservation` reserves stock (`available → reserved`), sets `expiresAt = now + 60 min`, writes `ORDER_CREATED` outbox. Data: `orderId`, items, `totalAmount`.
2. **Start checkout:** `checkoutHandler` → `initiateCheckout`. Checks owner, status, ≥ 36 min left. Reuses an open session or calls `createStripeCheckoutSession` (key `checkout:<orderId>`, ends at `expiresAt − 5 min`). `createPendingPayment` stores `stripeSessionId`. Returns `checkoutUrl`.
3. **Customer pays** on Stripe. Redirect to `/checkout/return` confirms nothing.
4. **Webhook arrives:** `express.raw` → `stripeWebhookHandler` → `processStripeWebhook` → `constructStripeEvent` (signature) → route by event type.
5. **Apply payment:** `applyPaidSession` → `finalizePaymentAndStockAtomic`: `PaymentEvent` insert, money check, order `PAID` (conditional), `reservedQuantity −= q`, payment `COMPLETED`, `PAYMENT_CONFIRMED` outbox.
6. **Email:** worker `flushOutboxBatch` (3 s) → BullMQ `ecommerce-events` → `processEmailJob` → `deliver`.
7. **Client polls** `GET /orders/:id/payment` → `getPaymentStatus`.
8. **Cleanup:** webhook `expired`, `cancelOrder`, or `expireStaleOrders` (60 s) release stock via `expireOrderAndReleaseStock` / `cancelOrderAndReleaseStock`, after checking Stripe.

### B. Visual maps

**Mind map**

```mermaid
mindmap
  root((Payment))
    API
      initiateCheckout
      processStripeWebhook
      getPaymentStatus
    Stripe
      Checkout session
      Signed webhook
      idempotencyKey
    Database
      Order
      Payment
      PaymentEvent
      Inventory
      OutboxEvent
    Safety
      Conditional updates
      Event id unique
      Reconciliation
    Worker
      Outbox poller
      Expiry sweeper
      Email worker
    Timing
      60 min reservation
      36 min minimum
      5 min buffer
      2 min grace
```

**Flowchart**

```mermaid
flowchart TD
  A[POST checkout] --> B{Owner, PENDING_PAYMENT,<br/>36 min left?}
  B -- no --> X1[403 / 400 / 409]
  B -- yes --> C[Stripe session + PENDING payment]
  C --> D[Customer pays]
  D --> E[Webhook + signature check]
  E -- bad --> X2[401]
  E --> F{Event type}
  F -- paid --> G[finalizePaymentAndStockAtomic]
  F -- expired / failed --> H[expire order, release stock]
  F -- other --> I[ignore, 200]
  G --> J{Result}
  J -- new --> K[PAID + outbox]
  J -- duplicate --> L[200 no change]
  J -- cannot apply --> M[NEEDS_RECONCILIATION, 200]
  J -- transient --> N[throw, Stripe retries]
  K --> O[Worker sends email]
```

State changes: see the diagrams in **Section 6.4 and 6.5**.

### C. Key components and data

**Components:** `payment.service` (rules) · `stripe.service` (Stripe calls) · `payment.repository` (DB transaction) · `order.repository` (stock, cancel, expire) · `order-expiry.service` (sweeper) · `outbox.service` + `email.worker` (async email).

**IDs and fields to remember**

- `Order.id`, `Order.expiresAt`, `Order.totalAmount` (Decimal)
- `Payment.stripeSessionId` (unique), `stripePaymentIntentId` (unique)
- `PaymentEvent.providerEventId` (unique) and synthetic ids `checkout-reconcile:`, `cancel-reconcile:`, `sweeper-reconcile:`
- Stripe `client_reference_id` = `metadata.orderId`
- `OutboxEvent.sourceId = payment:<orderId>:confirmed`
- Stripe idempotency key `checkout:<orderId>`

**Statuses:** Order `PENDING_PAYMENT / PAID / CANCELLED / EXPIRED`. Payment `PENDING / COMPLETED / FAILED`. PaymentEvent `SUCCESS / SKIPPED_ALREADY_PAID / NEEDS_RECONCILIATION`.

### D. Failure and recovery recap

| Failure                                                  | Handling                                                            | Recovery                                           |
| -------------------------------------------------------- | ------------------------------------------------------------------- | -------------------------------------------------- |
| Duplicate webhook                                        | Unique event id → `P2002` caught → duplicate                        | None needed                                        |
| Webhook lost                                             | Checkout, cancel and sweeper read Stripe                            | Automatic                                          |
| Amount/currency mismatch, order dead, inventory mismatch | Rollback, `NEEDS_RECONCILIATION`, 200                               | **Manual** (refund/fix). Monitoring: not confirmed |
| DB down or race                                          | Throw, Stripe retries                                               | Automatic via Stripe retry                         |
| Stripe down in sweeper                                   | Skip order                                                          | Next run                                           |
| Redis down                                               | Outbox row stays unpublished                                        | Next 3 s poll                                      |
| Email fails                                              | BullMQ 4 attempts, backoff                                          | After that: Not confirmed (no DLQ)                 |
| User abandons                                            | Session ends at `expiresAt − 5`, sweeper expires order after +2 min | Automatic                                          |

### E. Five facts to remember

1. The redirect page never confirms payment; only the signed webhook (or a direct Stripe read) does.
2. Stripe session ends 5 min before the reservation, and checkout needs 36 min left.
3. The whole payment application is one transaction, and its first step is the unique event-id insert.
4. Unfixable problems return **200** and write `NEEDS_RECONCILIATION`; transient ones throw so Stripe retries.
5. The sweeper asks Stripe before releasing stock; "never release stock someone may have paid for."

### F. Active-recall quiz

1. Why is `express.raw` mounted before `express.json` for the webhook?
2. What are the three places that can mark an order `PAID` without a webhook?
3. What happens to `availableQuantity` and `reservedQuantity` when payment succeeds?
4. Which database feature makes duplicate webhook events harmless?
5. When does the code return 200 even though the payment failed to apply?
6. Why must the Stripe session end before `Order.expiresAt`?
7. How does the outbox avoid "payment saved but email lost"?
8. What does the sweeper do when Stripe says the session is still `open`?

#### Check your answers

1. Stripe signs the exact bytes; parsing and re-serialising changes them, so signature verification would fail.
2. `initiateCheckout` (session `complete`), `closeCheckoutForOrder` during cancel, and `expireStaleOrders`. All call `applyPaidSession`.
3. `availableQuantity` is unchanged (reduced at order creation); `reservedQuantity` decreases by the quantity (reservation becomes a sale).
4. A unique index on `PaymentEvent.providerEventId`; the duplicate insert raises `P2002`, caught and treated as already processed.
5. Amount/currency mismatch, order already cancelled/expired, or reserved inventory mismatch (`ReconciliationRequiredError`), after recording `NEEDS_RECONCILIATION`.
6. So a customer can't pay for stock already released and possibly sold to someone else.
7. The outbox row is written inside the payment transaction, so it exists only if the payment committed. A worker publishes it later and retries on failure.
8. It skips the order (`skipped++`) and leaves stock reserved, because the customer could still pay.

### G. Interview refresh

**30 seconds:** "Order creation reserves stock for 60 minutes. Checkout creates a Stripe session that ends 5 minutes before the reservation. A signed webhook, verified on the raw body, triggers one transaction that records the event id, validates the amount, marks the order paid with a conditional update, converts reserved stock and writes an outbox event. Problems that retries can't fix are recorded for reconciliation; a sweeper recovers missed webhooks and releases abandoned stock after asking Stripe."

**1 minute:** Use Section 2.

**Three follow-ups**

1. _How do you make the webhook idempotent?_ Unique `providerEventId` inserted first in the transaction; `P2002` caught; also `SKIPPED_ALREADY_PAID` for a different event on a paid order; conditional order update.
2. _What if you lose the webhook?_ Checkout, cancel and the 60 s sweeper query Stripe and call `applyPaidSession` with synthetic ids.
3. _What isn't handled?_ Refunds, dead-letter queue, alerting on reconciliation rows, metrics, non-two-decimal currencies, stale product cache for up to 60 s.

---

## 14. Accuracy and open questions

| Open question                                                               | Where to confirm                                                                                                                                                                                                                                                        |
| --------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Who monitors `NEEDS_RECONCILIATION` rows, and any alerts                    | Runbook, `docs/operations/failure-scenarios.md`, infra alert config (not in code)                                                                                                                                                                                       |
| Stripe's webhook retry schedule and how long it retries                     | Stripe Dashboard / Stripe docs; not in this repo                                                                                                                                                                                                                        |
| Which Stripe events are subscribed on the webhook endpoint in the Dashboard | Stripe Dashboard config                                                                                                                                                                                                                                                 |
| Whether `async_payment_*` events can occur in practice                      | Card-only is configured in `createStripeCheckoutSession`; handlers exist defensively. Dashboard config not visible                                                                                                                                                      |
| Rate limiting for checkout, status and webhook endpoints                    | Gateway/WAF or middleware outside the files I read                                                                                                                                                                                                                      |
| Dead-letter or alerting for failed BullMQ email jobs                        | Not in code; `removeOnFail: 500` only keeps failed jobs                                                                                                                                                                                                                 |
| Whether a poison outbox row has ever blocked the queue                      | Production data                                                                                                                                                                                                                                                         |
| Refund and partial payment flows                                            | Not implemented in the provided code (README lists refunds as a gap)                                                                                                                                                                                                    |
| Production email transport                                                  | `EMAIL_TRANSPORT` is `log` by default and throws in production; real value is deployment config                                                                                                                                                                         |
| Whether the session-created-but-payment-not-saved case is handled           | Behaviour inferred from the idempotency key and `upsert`; no test seen                                                                                                                                                                                                  |
| Orders whose session was created but whose `Payment` row was never saved    | The sweeper then expires the order without asking Stripe (it only asks when a `PENDING` payment with a session id exists). The session still ends 5 minutes before `expiresAt`, so the risk looks small, but this is my reading of the code, not something I saw tested |
| Production deployment topology (number of API/worker instances)             | `docs/operations/aws-deployment.md`, `docker-compose.yml` (not read for this document)                                                                                                                                                                                  |
| Your personal contribution                                                  | **[add your exact contribution]**                                                                                                                                                                                                                                       |

Files I read for this document: everything listed in Section 11, plus `payment.constants.ts`, `.env.example` (variable names only, values not copied) and the tail of `src/modules/payments/README.md`. I did not read `docs/` beyond file names, `IMPLEMENTATION_STATUS.md`, `authRateLimit.ts` or `logger.ts` internals, so claims about them are marked accordingly.
