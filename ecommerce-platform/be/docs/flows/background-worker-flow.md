# Background Worker (Email Worker, Outbox Poller, Expiry Sweeper) — End-to-End Technical Deep Dive

> Scope: the separate **worker process** in `src/workers/email.worker.ts`. It runs three jobs at the same time: (1) an email consumer, (2) a transactional-outbox poller, (3) an order-expiry sweeper.
> Related document: `docs/flows/payment-flow.md` covers the payment logic that the sweeper calls into. This document focuses on the worker itself and does not repeat that payment logic.
> Labels used: **Confirmed** (read in code), **Inference** (my reasoning), **Not confirmed from the provided code**.

---

## 1. Purpose and outcome

**Problem in plain words.** Some work must not happen inside an HTTP request:

- Sending an email is slow and can fail. It must never make "create order" or "payment" fail.
- Reserved stock must be given back if a customer never pays. No HTTP request exists at that moment, so something must wake up on a timer.
- Redis (the queue) can be down while PostgreSQL is fine. A committed order must still produce its email later.

The worker solves all three. It is a second Node.js process, started separately from the API.

**Who starts it.** An operator or orchestrator: `npm run worker` (dev, `tsx`), `npm run worker:prod` (`node dist/workers/email.worker.js`), or the `worker` service in `docker-compose.yml`. Nothing in the API starts it.

**What success looks like**

| Job | Success |
| --- | --- |
| Outbox poller | Every `OutboxEvent` row eventually has `publishedAt` set and a matching BullMQ job exists. |
| Email consumer | A job for `USER_REGISTERED`, `ORDER_CREATED` or `PAYMENT_CONFIRMED` is processed and `deliver()` returns without error. |
| Expiry sweeper | Overdue `PENDING_PAYMENT` orders become `EXPIRED` and their stock returns to `availableQuantity`. Orders that may have been paid are never released. A paid one is marked `PAID`. |

---

## 2. One-minute explanation

> "We run a separate worker process next to the API. The API never talks to Redis when it commits an order, a user or a payment. It writes a row to an `OutboxEvent` table in the same database transaction. The worker polls that table every 3 seconds and publishes each row to a BullMQ queue called `ecommerce-events`, using the row id as the job id so duplicates are ignored. The same worker also consumes that queue with concurrency 3: it finds the recipient, picks a subject by event name, and sends the email through either a log transport (dev only) or an HTTP webhook transport. BullMQ retries a failed job up to 4 times with exponential backoff. Third, every 60 seconds the worker runs an order-expiry sweeper. It releases stock for orders that stayed unpaid, but it asks Stripe first so it never releases stock for a customer who paid. Delivery is at-least-once, so the email send carries an idempotency key. Both pollers have an in-process flag that stops a slow run from overlapping the next one, and all database state changes use conditional updates, so several worker instances are safe."

---

## 3. Big-picture architecture

### 3.1 Components

| Component | File | Responsibility |
| --- | --- | --- |
| Worker entry | `src/workers/email.worker.ts` | Creates the BullMQ `Worker`, starts two `setInterval` timers, handles shutdown. Importing this file starts everything (side effects at import time). |
| Outbox writers (API side) | `auth.repository.ts` `createUser`; `order.repository.ts` `createOrderWithReservation`; `payment.repository.ts` `finalizePaymentAndStockAtomic` | Insert `OutboxEvent` rows inside their own DB transactions. |
| Outbox publisher | `src/common/queue/outbox.service.ts` `flushOutboxBatch` | Reads unpublished rows, publishes them, stamps `publishedAt`. |
| Queue publisher | `src/common/queue/bullmqQueue.service.ts` `BullMqQueueService.publish`, `redisQueueConnection` | Adds a job to the `ecommerce-events` queue (4 attempts, exponential backoff). |
| Queue interface and local record | `queue.interface.ts`, `localQueue.service.ts`, `index.ts` | `QueueService` interface (broker-agnostic); `LocalQueueService` keeps an in-memory copy of published events. |
| Email consumer | `email.worker.ts` `processEmailJob`, `deliver` | Resolve recipient, choose subject, send. |
| Expiry sweeper | `src/modules/payments/order-expiry.service.ts` `expireStaleOrders` | Release or recover overdue orders. |
| Order DB helpers | `order.repository.ts` `findExpiredPendingOrders`, `expireOrderAndReleaseStock` | Query overdue orders, atomic expire plus stock release. |
| Stripe wrapper | `stripe.service.ts` `expireCheckoutSession` | Close or re-read a session. |
| PostgreSQL (Prisma) | `OutboxEvent`, `Order`, `Payment`, `Inventory`, `User` | Durable state. |
| Redis (BullMQ) | queue `ecommerce-events` | Job storage, retries, delays. |
| Email provider | `EMAIL_API_URL` | External HTTP endpoint. Not bundled; the code only POSTs JSON to it. |

### 3.2 Diagram

```mermaid
flowchart LR
  subgraph API[API process: server.ts]
    TX[Business transactions<br/>user, order, payment]
  end
  DB[(PostgreSQL<br/>OutboxEvent, Order,<br/>Payment, Inventory)]
  subgraph WK[Worker process: email.worker.ts]
    POLL[Outbox poller<br/>every 3s]
    SWEEP[Expiry sweeper<br/>every 60s + at start]
    CONS[Email Worker<br/>concurrency 3]
  end
  RQ[(Redis<br/>BullMQ ecommerce-events)]
  ST[Stripe]
  EM[Email provider<br/>HTTP]

  TX -->|same transaction| DB
  POLL -->|read unpublished| DB
  POLL -->|queue.add| RQ
  RQ --> CONS
  CONS -->|lookup recipient| DB
  CONS --> EM
  SWEEP --> DB
  SWEEP -->|expire or read session| ST
```

---

## 4. Important concepts and terminology

| Term | Meaning here |
| --- | --- |
| Worker process | A separate Node process. Its only job is background work. If it is not running, nothing drains the outbox and nothing expires orders. |
| Transactional outbox | Instead of calling Redis from the API, the API inserts an `OutboxEvent` row in the same DB transaction as its data. A later process publishes the row. The row exists if and only if the data committed. |
| `OutboxEvent` | Table: `id`, `sourceId` (unique), `eventType`, `payload` (JSON), `createdAt`, `publishedAt` (null = not yet published), `attempts`, `lastError`. |
| `sourceId` | Business-level dedupe key written at insert time: `user:<id>:registered`, `order:<id>:created`, `payment:<orderId>:confirmed`. Unique, so a business event can be recorded only once. |
| BullMQ | Redis-based job queue library. Queue name: `ecommerce-events`. |
| `jobId` | BullMQ job identifier. The outbox row `id` is used, so adding the same row twice is ignored by BullMQ (while the job still exists in Redis). |
| Job name | The event type, for example `PAYMENT_CONFIRMED`. `processEmailJob` uses `job.name` to pick the subject. |
| At-least-once delivery | A job may be processed more than once, never silently dropped. Consumers must tolerate repeats. |
| Idempotency key | Value that lets the receiver recognise a repeated request. Here: `String(job.id)`, sent as the `idempotency-key` header. |
| Backoff | Waiting longer between retries. Here exponential from a 1 second base (BullMQ doubles each time). |
| Sweeper | The expiry job `expireStaleOrders`. |
| Grace period | `EXPIRY_GRACE_MINUTES = 2`: only orders with `expiresAt` older than now minus 2 minutes are swept. |
| Overlap guard | Boolean flags `pollInProgress` and `sweepInProgress`. A tick is skipped if the previous run is still going. |
| Email transport | `EMAIL_TRANSPORT`: `log` (default, simulated) or `webhook` (real HTTP call). |

### Event types handled by the email worker

| Event (job name) | Written by | Payload | Subject |
| --- | --- | --- | --- |
| `USER_REGISTERED` | `createUser` (auth.repository) | `{ userId, email }` | "Welcome to the store" |
| `ORDER_CREATED` | `createOrderWithReservation` | `{ orderId, userId, amount, currency }` | "Your order was created" |
| `PAYMENT_CONFIRMED` | `finalizePaymentAndStockAtomic` | `{ orderId, paymentId, amount, currency }` | "Your payment was confirmed" |

Any other name throws `Unrecognized notification job <name>`.

### Timers and numbers

| Value | Where | Number |
| --- | --- | --- |
| Outbox poll interval | `email.worker.ts` | 3000 ms |
| Outbox batch size | `flushOutboxBatch(limit = 25)` | 25 rows per tick |
| Sweeper interval | `email.worker.ts` | 60 000 ms, plus once at startup |
| Sweeper batch size | `expireStaleOrders` (`options.limit ?? 50`) | 50 orders per run |
| Sweeper grace | `payment.constants.ts` | 2 minutes |
| Email concurrency | `new Worker(..., { concurrency: 3 })` | 3 jobs at once |
| Job attempts | `BullMqQueueService.publish` | 4 (1 try + 3 retries) |
| Backoff | same | exponential, 1000 ms base |
| Finished job retention | same | `removeOnComplete: 500`, `removeOnFail: 500` |
| Email HTTP timeout | `deliver` | 10 000 ms (`AbortSignal.timeout`) |

---

## 5. End-to-end flow

### 5.0 Stages

| # | Stage | Where |
| --- | --- | --- |
| 1 | API writes an outbox row with its data | API transaction |
| 2 | Worker boots and starts its three loops | `email.worker.ts` |
| 3 | Outbox poller publishes rows to BullMQ | `flushOutboxBatch` |
| 4 | Email consumer processes a job | `processEmailJob`, `deliver` |
| 5 | Expiry sweeper cleans up overdue orders | `expireStaleOrders` |
| 6 | Graceful shutdown | `shutdown()` |

### 5.1 Main success path (outbox to email)

```mermaid
sequenceDiagram
  autonumber
  participant API as API transaction
  participant DB as PostgreSQL
  participant P as Outbox poller (worker)
  participant Q as BullMQ / Redis
  participant C as Email Worker (worker)
  participant E as Email provider

  API->>DB: INSERT business rows + OutboxEvent (one tx)
  loop every 3s
    P->>DB: SELECT unpublished ORDER BY createdAt LIMIT 25
  end
  P->>Q: add(eventType, payload, jobId = outbox id)
  Q-->>P: ok
  P->>DB: UPDATE publishedAt = now, attempts + 1
  Q->>C: deliver job to processEmailJob
  C->>DB: look up recipient email if needed
  C->>E: POST {to, subject, text} + idempotency-key
  E-->>C: 2xx
  C-->>Q: job completed
```

### Stage 1. The API writes the outbox row

- **Trigger:** registration, order creation, or a verified payment (see `payment-flow.md`).
- **Handler:** the repository function that owns the transaction.
- **Input:** the business data.
- **Change:** `tx.outboxEvent.create({ sourceId, eventType, payload })` in the same `$transaction`.
- **Success:** both the business rows and the outbox row commit. **Failure:** both roll back, so no email is ever queued for something that did not happen.
- **Correction to a common assumption:** the API does **not** publish to Redis in these flows. In `auth.service.ts`, `registerUser` has `if (queue) await queue.publish("USER_REGISTERED", ...)`, but `queue` only comes from `deps.queue`, which the production code never passes. It exists for unit tests (`queue.test.ts`). So registration does not publish twice. (Confirmed by reading the code and the comment "Explicit queue injection is retained for isolated unit tests". I did not check every caller of `registerUser`; the controller grep showed no `queue` reference.)

### Stage 2. Worker startup

When the file is loaded (`email.worker.ts`):

1. A BullMQ `Worker` is created immediately for queue `ecommerce-events`, with `redisQueueConnection(true)` and `concurrency: 3`. Event handlers log `completed` and `failed`.
2. `setInterval(..., 3000)` starts the outbox poller.
3. `setInterval(runExpirySweep, 60_000)` starts the sweeper, and `void runExpirySweep()` runs it once right away "to catch up after downtime".
4. `SIGINT` and `SIGTERM` handlers are registered.
5. Logs `Email worker, outbox publisher and order expiry sweeper started`.

Worker connection settings (`redisQueueConnection`): host, port, optional username and password parsed from `REDIS_URL`; `maxRetriesPerRequest: null` for the worker (BullMQ needs this for blocking reads), `1` for the producer; `enableOfflineQueue: false` so the producer fails fast when Redis is down.

### Stage 3. Outbox poller: `flushOutboxBatch(limit = 25)`

- **Trigger:** timer every 3 s. If `pollInProgress` is true, the tick returns immediately.
- **Steps:**
  1. `findMany({ where: { publishedAt: null }, orderBy: { createdAt: "asc" }, take: 25 })`.
  2. For each row, in order: `bullMqQueueService.publish(event.eventType, event.payload, event.id)`.
  3. Inside `publish`: first `localQueueService.publish(...)` (in-memory record plus an info log), then in test mode return, otherwise `getQueue()` and `q.add(eventName, payload, { jobId, attempts: 4, backoff: { type: "exponential", delay: 1000 }, removeOnComplete: 500, removeOnFail: 500 })`.
  4. On success: `update` the row with `publishedAt = now`, `attempts + 1`, `lastError = null`.
  5. On error: `update` with `attempts + 1` and `lastError` (first 200 chars), log `Outbox enqueue failed; will retry`, then **`break`**. The rest of the batch waits for the next tick.
- **Errors escaping the function** (for example the DB read fails) are caught in the timer callback and logged as a warning `Outbox poll failed`. The `finally` block always resets `pollInProgress`.
- **Return:** number of rows published (only used by callers and tests; the timer ignores it).

Example row after a successful publish:

```json
{
  "id": "5d1c...",
  "sourceId": "payment:b3f1...:confirmed",
  "eventType": "PAYMENT_CONFIRMED",
  "payload": { "orderId": "b3f1...", "paymentId": "9c2e...", "amount": "49.98", "currency": "USD" },
  "publishedAt": "2026-11-07T10:00:03.000Z",
  "attempts": 1,
  "lastError": null
}
```

### Stage 4. Email consumer: `processEmailJob(job)`

- **Trigger:** BullMQ hands a job to the worker (up to 3 at the same time).
- **Recipient lookup order:**
  1. `data.email` if it is a string (used by `USER_REGISTERED`).
  2. Else `prisma.user.findUnique({ where: { id: data.userId } })`.
  3. Else `prisma.order.findUnique(...).user.email` using `data.orderId` (used by `PAYMENT_CONFIRMED`, whose payload has `orderId` but no `userId`; `ORDER_CREATED` resolves at step 2 because its payload carries `userId`).
  4. If none found: `throw "Cannot deliver email: recipient missing"`.
- **Subject:** looked up in `subjectMap[job.name]`; unknown name throws.
- **Send:** `deliver({ to, subject, text, idempotencyKey: String(job.id) })`. The body text is `"<subject>. Reference: <orderId | userId | jobId>."`.
- **`deliver` branches:**

| `EMAIL_TRANSPORT` | Behaviour |
| --- | --- |
| `log` and `NODE_ENV=production` | Throws "Log email transport cannot deliver production emails". |
| `log` otherwise | Logs `SIMULATED EMAIL ONLY - NOT SENT` and returns. |
| `webhook` and `EMAIL_API_URL` or `EMAIL_API_KEY` missing | Throws. |
| `webhook` | `fetch(EMAIL_API_URL, POST)` with `authorization: Bearer <key>`, `idempotency-key`, JSON `{to, subject, text}`, 10 s timeout. A non-2xx response throws `Email transport rejected job: HTTP <status>`. |

- **Success:** returns `{ processed: true }`; the `completed` handler logs the job id and name.
- **Failure:** any throw makes BullMQ retry (see Section 7).

### Stage 5. Expiry sweeper: `expireStaleOrders()`

- **Trigger:** every 60 s and once at startup. Guarded by `sweepInProgress`.
- **Selection:** `findExpiredPendingOrders(cutoff, 50)`: status `PENDING_PAYMENT`, `expiresAt < now − 2 min`, oldest first, with the latest payment (`id`, `status`, `stripeSessionId`). Served by the index `Order(status, expiresAt)`.
- **Per order (each in its own try/catch):**

```mermaid
flowchart TD
  A[Overdue order] --> B{Latest payment PENDING<br/>with session id?}
  B -- no --> X[expireOrderAndReleaseStock]
  B -- yes --> C[expireCheckoutSession]
  C -->|Stripe error| S0[caught: skipped++, next run]
  C -->|complete + paid| P[applyPaidSession<br/>sweeper-reconcile:sessionId]
  P -->|processed| R[recoveredPaid++]
  P -->|needs reconciliation| S1[skipped++]
  C -->|complete, not paid| S2[skipped++: still settling]
  C -->|still open| S3[skipped++: never release payable stock]
  C -->|expired| X
  X -->|this call won| E[expired++]
```

- **Result:** `{ expired, recoveredPaid, skipped }`, logged only when at least one order was found.
- `expireOrderAndReleaseStock` is one transaction: conditional `PENDING_PAYMENT → EXPIRED` update, `releaseReservedStock` (guarded by `reservedQuantity >= quantity`), and pending payments set to `FAILED`. If another process already changed the order, `count !== 1` and it returns `{ expired: false }`.
- **Product caches are not cleared** by this path (the cache invalidation lives in `order.service.ts`, which the sweeper does not call). The payments README lists stale stock up to 60 seconds as a known limitation.

### Stage 6. Graceful shutdown

On `SIGINT` or `SIGTERM`: log, `clearInterval` for both timers, `await emailWorker.close()` (BullMQ waits for active jobs), `bullMqQueueService.close()`, `prisma.$disconnect()`, `process.exit(0)`. Note: `clearInterval` does not wait for a poll or sweep that is already running mid-way; those are cut when the process exits after the other closes finish (**Inference** from the code; no wait on `pollInProgress` or `sweepInProgress`).

---

## 6. Data and state changes

### 6.1 `OutboxEvent` lifecycle

```mermaid
stateDiagram-v2
  [*] --> Unpublished: API inserts row (publishedAt null)
  Unpublished --> Unpublished: publish failed, attempts + 1, lastError set
  Unpublished --> Published: queue.add ok, publishedAt set
  Published --> [*]
```

There is no status column; "state" is `publishedAt IS NULL` or not. No "failed permanently" state exists.

### 6.2 BullMQ job lifecycle (library behaviour with these options)

```mermaid
stateDiagram-v2
  [*] --> Waiting: add with jobId
  Waiting --> Active: worker picks it up
  Active --> Completed: processEmailJob returns
  Active --> Delayed: throws, attempts left, backoff
  Delayed --> Waiting: backoff elapsed
  Active --> Failed: throws on attempt 4
```

The state names come from BullMQ, not from this repo's code. Only the options (`attempts`, `backoff`, `removeOn*`) are set in this repo.

### 6.3 Tables touched by each job

| Job | Reads | Writes |
| --- | --- | --- |
| Outbox poller | `OutboxEvent` | `OutboxEvent.publishedAt`, `attempts`, `lastError` |
| Email consumer | `User`, `Order` (recipient lookup) | nothing in the DB |
| Sweeper | `Order`, `Payment`, `OrderItem` | `Order.status`, `Inventory` counters, `Payment.status`, and via `applyPaidSession` also `PaymentEvent`, `OutboxEvent` |

### 6.4 Order state changes by the sweeper

`PENDING_PAYMENT → EXPIRED` (stock released) or `PENDING_PAYMENT → PAID` (payment recovered). For the full order and payment state diagrams see `payment-flow.md` Sections 6.4 and 6.5.

### 6.5 Database safety net

Migration `20261024120000_outbox_and_constraints` adds CHECK constraints: `Inventory.availableQuantity >= 0`, `Inventory.reservedQuantity >= 0`, `OrderItem.quantity > 0`. A bug in stock release therefore fails loudly instead of going negative.

---

## 7. Error handling and failure scenarios

| Scenario | What the code does | Result |
| --- | --- | --- |
| Redis down when the API commits | API never touches Redis here; row is written to PostgreSQL | Order/payment succeeds; email delayed |
| Redis down when the poller runs | `publish` throws (producer has `enableOfflineQueue: false`, 1 retry); `attempts + 1`, `lastError` stored, batch stops | Retried every 3 s until Redis returns |
| Worker crashes after `q.add` but before `publishedAt` update | Row still unpublished; next poll adds the same `jobId` again | BullMQ ignores the duplicate while that job still exists in Redis (comment in code). See "Not confirmed" below for the edge case |
| Two worker instances poll at once | Each reads the same rows; same `jobId` dedupes in BullMQ; both update the row | Safe but `attempts` can count twice. The `pollInProgress` flag is per process only |
| Poll overlaps (slow DB or Redis) | Flag skips the tick | No double-run in one process |
| Email provider returns non-2xx or times out (10 s) | `deliver` throws; BullMQ retries up to 4 attempts with exponential backoff from 1 s | After attempt 4 the job stays in BullMQ's failed set (last 500 kept). Outbox row is already `publishedAt` set, so the outbox will **not** resend it |
| Worker crashes after the provider accepted the email but before job ack | Job is retried | Provider may send twice unless it honours the `idempotency-key` header (stated in `docs/operations/failure-scenarios.md`) |
| Recipient not found | Throws; retried 4 times, each time the same DB lookup | Will fail all 4 attempts if the user or order is truly missing (retrying cannot help) |
| Unknown job name | Throws; retried 4 times | Same, pointless retries |
| `EMAIL_TRANSPORT=log` in production | Every job throws and fails after 4 attempts | No real emails; failures visible in logs. Outbox rows are already marked published |
| `EMAIL_TRANSPORT=webhook` without URL or key | Throws on every job | Same |
| Stripe unreachable in sweeper | That order's error is caught; `skipped++` | Retried next run (60 s) |
| Sweeper itself throws (for example the DB query fails) | Caught in `runExpirySweep`, logged `Order expiry sweep failed`; flag reset | Next tick retries |
| Two sweepers act on the same order | Conditional updates; one wins, the other gets `expired: false` | Safe (confirmed by file header and `expireOrderAndReleaseStock`) |
| Sweeper's `closeSession` returns `open` | Order skipped | Never release payable stock |
| Worker not running | Outbox grows, orders never expire | Stock stays reserved indefinitely. Payments README troubleshooting lists this |
| Worker restarts after downtime | Poller drains the backlog; sweeper runs once at startup | Automatic catch-up |

### Possible problems I found while reading (my reading of the code, not tested)

1. **Poison row blocks the outbox.** `flushOutboxBatch` does `break` on the first failure and always reads oldest first with no `attempts` cap. If one row can never be published (for example a payload BullMQ rejects), it stays at the head and every later row is stuck behind it. Redis being down is not a poison row, since it fails the same way for all.
2. **Email is lost after the 4th failure.** After the outbox marks a row published, the only copy lives in BullMQ. After attempt 4, nothing re-enqueues it. No dead-letter queue, no replay tool, no alert exists in the provided code (the queue doc admits "dead-letter reconciliation dashboard" is a gap).
3. **Reconciliation loop in the sweeper.** If a paid session has an amount mismatch while the order is still `PENDING_PAYMENT`, `applyPaidSession` records a `NEEDS_RECONCILIATION` event under the id `sweeper-reconcile:<sessionId>`. On the next run, the event insert hits the unique index, `finalizePaymentAndStockAtomic` returns `alreadyProcessed`, and `expireStaleOrders` counts it as `recoveredPaid` and logs "Sweeper found a paid session the webhook had not applied". The order stays `PENDING_PAYMENT`, so it is picked up again every minute, forever, until a human fixes it. Stock is kept reserved (arguably the safe outcome), but the counter and log are misleading, and since the query takes 50 orders oldest first, enough such orders could crowd out newer overdue ones. Confirm by reproducing with the mismatch test fixture.
4. **Deduplication window.** `jobId` dedupe only works while BullMQ still has the job. With `removeOnComplete: 500` and `removeOnFail: 500`, a very old job could be trimmed and the same id re-added if its outbox row were still unpublished. That would need a long gap between `q.add` and the `publishedAt` update, so it is unlikely; it is my inference from how BullMQ retention works.
5. **Cache not cleared on sweep** (documented limitation, see Stage 5).
6. **`failed` log fires per failed attempt.** BullMQ emits `failed` on each failed attempt, not only the last one (my recollection of BullMQ behaviour, not shown in this repo), so an error log does not always mean the job is finished.

**Not confirmed from the provided code:** dead-letter queue, replay of failed jobs, retention cleanup for old `OutboxEvent` rows (the table only grows; the queue doc says "no retention cleanup yet"), alerting on outbox age.

---

## 8. Security and reliability

| Topic | What the code shows |
| --- | --- |
| No inbound network surface | The worker has no HTTP server and no routes (confirmed: file has none). |
| Secrets | `EMAIL_API_KEY`, Redis password and DB URL come from environment (`env.ts`). The email key is sent only in the `Authorization` header and not logged. Logger redacts `authorization`, `password`, `token`, `secret` keys (`logger.ts`). |
| Email transport safety | `log` transport refuses to run in production, so the system cannot pretend emails were sent. |
| Idempotency | `OutboxEvent.sourceId` unique; BullMQ `jobId` = outbox id; `idempotency-key` header on the email call; sweeper uses conditional updates and idempotent `applyPaidSession`. |
| Timeouts | Email call 10 s so a hung provider cannot hold one of 3 slots forever. No timeout on the Stripe call inside the sweeper was seen in the files I read (Stripe SDK defaults apply; not confirmed). |
| Reliability | Outbox keeps API independent of Redis; sweeper per-order try/catch isolates failures; overlap flags; graceful shutdown closes the worker first. |
| Least privilege | Container runs as `USER node` (Dockerfile). Network and IAM details are in `docs/operations/aws-deployment.md` (not verified here). |
| Data in the queue | Payloads carry ids, amounts and (for `USER_REGISTERED`) an email address, stored in Redis for up to 500 finished jobs. Redis encryption and access control: Not confirmed from the provided code. |
| Email content | Plain text with reference id only; no card data. |

**Not confirmed:** TLS to Redis (`redisQueueConnection` sets no `tls` option), TLS to the email provider (depends on the URL you configure), worker health check (the compose file has no `healthcheck` for `worker`, unlike `api`).

---

## 9. Observability and testing

### Logs (pino, `src/common/logger.ts`)

| Message | Level | Meaning |
| --- | --- | --- |
| `Email worker, outbox publisher and order expiry sweeper started` | info | Boot |
| `[LocalQueueService] Event published: <name>` | info | Local record created |
| `BullMQ job enqueued` | info | `q.add` succeeded |
| `Failed to push to BullMQ queue; caller will retry` | warn | Redis problem |
| `Outbox enqueue failed; will retry` | error | Batch stopped |
| `Outbox poll failed` | warn | Poll threw (for example DB) |
| `Email job completed` / `Email job failed` | info / error | Per job |
| `SIMULATED EMAIL ONLY - NOT SENT` | info | Log transport |
| `Order expiry sweep finished` | info | Summary `{expired, recoveredPaid, skipped}` |
| `Sweeper found a paid session the webhook had not applied` | warn | Missed webhook recovered |
| `Sweeper skipped order: ...` | warn | Still open, or still settling |
| `Sweeper failed to process order; will retry next run` | error | Per-order failure |
| `Order expiry sweep failed` | error | Whole run failed |

In the outbox table, `attempts` and `lastError` act as built-in diagnostics. A useful query: unpublished rows ordered by `createdAt` (the oldest age is the backlog signal).

**Not confirmed from the provided code:** metrics, traces, a worker health endpoint, or alerts. `docs/operations/failure-scenarios.md` recommends alerting on "outbox oldest unpublished age" and "worker failed-job count", but no code produces those numbers. The health module has no outbox or worker check (my grep of `health.service.ts` found none).

### Tests

| File | Covers |
| --- | --- |
| `src/tests/payments.integration.test.ts` | `expireStaleOrders` end to end with a fake Stripe (paid, expired, open, Stripe down, no checkout) and the grace period. Also checks that a `PAYMENT_CONFIRMED` outbox row is created. |
| `src/tests/queue.test.ts` | `LocalQueueService` contract, and `registerUser` with an injected queue. |

**Gaps (no test found by `grep` for these names in `src/tests`):** `flushOutboxBatch` (publish success, failure and stop-on-error), `processEmailJob` (recipient lookup, unknown job), `deliver` (transports, timeout), overlap guards, shutdown, and the reconciliation loop in Section 7. DB-backed tests skip when PostgreSQL is not reachable. `BullMqQueueService` returns early in `NODE_ENV=test`, so real Redis behaviour is never exercised by the tests.

---

## 10. Important design decisions and trade-offs

| Decision | Benefit | Trade-off or follow-up | Rationale source |
| --- | --- | --- | --- |
| Separate worker process | API latency and availability do not depend on email or Redis; can scale and deploy separately | Must be deployed and monitored; if it is down nothing runs | **Confirmed** (file header, docs) |
| Transactional outbox instead of publishing in the request | No "committed but never announced" or "announced but rolled back" | Extra table, polling delay up to ~3 s, table growth, at-least-once | **Confirmed** (`outbox.service.ts`, `queue.md`) |
| Poll with `setInterval` instead of a DB trigger or CDC | Very simple | Constant DB reads; latency; no backoff on failures | **Inference** |
| Row id as `jobId` | Duplicate enqueue is ignored | Only while the job remains in Redis | **Confirmed** (comment) |
| Stop the batch on first error | Keeps order; avoids hammering a down Redis | Head-of-line blocking by a poison row | **Confirmed** (`break`); impact is my reading |
| BullMQ retries (4, exponential) for email | Handles flaky provider | No dead-letter; non-retryable errors are retried too | **Confirmed** |
| Idempotency key = job id | Provider can drop repeats | Only helps if provider supports it | **Confirmed** (comment) |
| Sweeper in the same process as email | One deploy unit, runs even without queue use | Slow Stripe calls and email jobs share one event loop; scaling the worker scales both | **Inference** |
| `setInterval` with overlap flag instead of a cron or scheduler (BullMQ repeatable jobs) | No extra infra | Each worker instance runs its own timer, so N workers do N sweeps (safe but redundant) | Safety is **confirmed**; choice rationale is **inference** |
| Sweeper asks Stripe before releasing stock | Never sells stock a customer paid for | Stripe outage delays cleanup | **Confirmed** |
| Grace period of 2 minutes | Covers clock skew and late webhooks | Stock held slightly longer | **Confirmed** (constant) |
| `QueueService` interface and `LocalQueueService` | Broker can be swapped (comment mentions SQS) | Local in-memory copy is only a debugging record and is lost on restart | **Confirmed** (comments) |

Alternatives an interviewer may raise: BullMQ repeatable jobs or a scheduler for the sweeper; `SELECT ... FOR UPDATE SKIP LOCKED` for the outbox so several pollers share work without duplicates; Debezium/CDC; a dead-letter queue; SQS/SNS instead of Redis; sending email directly in the request.

---

## 11. Code map

| File | Function / class / config | Responsibility |
| --- | --- | --- |
| `src/workers/email.worker.ts` | `emailWorker` (BullMQ `Worker`) | Consume `ecommerce-events`, concurrency 3 |
| | `processEmailJob` | Recipient, subject, send |
| | `deliver` | `log` or `webhook` transport, 10 s timeout |
| | `outboxInterval` / `pollInProgress` | 3 s outbox loop with overlap guard |
| | `runExpirySweep` / `expiryInterval` / `sweepInProgress` | 60 s sweeper loop plus startup run |
| | `shutdown` | Graceful stop |
| `src/common/queue/outbox.service.ts` | `flushOutboxBatch` | Publish unpublished rows, stamp or record error |
| `src/common/queue/bullmqQueue.service.ts` | `BullMqQueueService.publish`, `getQueue`, `close`, `redisQueueConnection`, `bullMqQueueService` | Add jobs with attempts/backoff; connection options |
| `src/common/queue/queue.interface.ts` | `QueueService` | Broker-agnostic contract |
| `src/common/queue/localQueue.service.ts` | `LocalQueueService`, `localQueueService` | In-memory event record |
| `src/common/queue/index.ts`, `src/common/queue.ts` | re-exports, `queueService` alias | Public import path |
| `src/modules/payments/order-expiry.service.ts` | `expireStaleOrders`, `ExpirySweepResult` | Sweeper logic |
| `src/modules/payments/payment.constants.ts` | `EXPIRY_GRACE_MINUTES` | Grace period |
| `src/modules/payments/payment.service.ts` | `applyPaidSession` | Idempotent payment apply (used by the sweeper) |
| `src/modules/payments/stripe.service.ts` | `expireCheckoutSession` | Close or re-read session |
| `src/modules/orders/order.repository.ts` | `findExpiredPendingOrders`, `expireOrderAndReleaseStock`, `releaseReservedStock` | Query and atomic release |
| `src/modules/auth/auth.repository.ts` | `createUser` | Writes `USER_REGISTERED` outbox row |
| `src/modules/orders/order.repository.ts` | `createOrderWithReservation` | Writes `ORDER_CREATED` |
| `src/modules/payments/payment.repository.ts` | `finalizePaymentAndStockAtomic` | Writes `PAYMENT_CONFIRMED` |
| `prisma/schema.prisma` | `OutboxEvent` | Outbox table, index `[publishedAt, createdAt]` |
| `prisma/migrations/20261024120000_outbox_and_constraints` | migration | Creates outbox, CHECK constraints |
| `src/config/env.ts` | `EMAIL_TRANSPORT`, `EMAIL_API_URL`, `EMAIL_API_KEY`, `REDIS_URL`, `NODE_ENV` | Configuration |
| `package.json` | scripts `worker`, `worker:prod` | How to start it |
| `docker-compose.yml` | service `worker` | Runs `node dist/workers/email.worker.js` with `restart: unless-stopped` |
| `Dockerfile` | build stage | One image for API and worker, `USER node` |
| `src/tests/payments.integration.test.ts`, `src/tests/queue.test.ts` | tests | Sweeper, local queue |
| `docs/infrastructure/queue.md`, `docs/operations/failure-scenarios.md` | project notes | Author's description and known gaps |

---

## 12. Interview questions and answers

> Do not claim ownership unless it is true. Use **[add your exact contribution]**.

### Q1. Why a separate worker process?
**Say:** "Email, queue publishing and cleanup are slow or can fail independently of the user's request. A separate process keeps the API fast and available. It also lets us deploy and scale the worker on its own. The cost is another thing to deploy and monitor, because if it is down, nothing drains the outbox and nothing expires orders."
**Follow-up:** How do you know it is running? → There is no health check or metric for it in the code (Section 9). Compose only has `restart: unless-stopped`.

### Q2. What is the transactional outbox and why use it?
**Say:** "The API writes an `OutboxEvent` row in the same DB transaction as the business change. A poller later publishes it. That avoids two bad cases: committing data but losing the event because Redis was down, or publishing an event for a transaction that rolled back."
**Mention:** unique `sourceId`, `publishedAt IS NULL` meaning pending, 3 s poll, batch of 25, oldest first.
**Follow-up:** Delivery guarantee? → At-least-once.

### Q3. How do you avoid duplicate jobs and duplicate emails?
**Say:** "The outbox row id is the BullMQ `jobId`, so adding it twice is ignored. The email call sends the job id as an `idempotency-key` header. That only prevents duplicate emails if the provider honours it, which the code can't guarantee."
**Warning:** The provider is not bundled; I can't say whether yours supports it.

### Q4. What happens if Redis is down?
**Say:** "Orders and payments still commit, because the API only writes to PostgreSQL. The poller's publish fails, the row stays unpublished with `attempts` and `lastError` updated, and the batch stops. It retries every 3 seconds and catches up when Redis returns."

### Q5. What happens if the email provider fails?
**Say:** "`deliver` throws. BullMQ retries up to 4 attempts with exponential backoff from 1 second. After that the job stays in the failed set, up to 500 are kept. There is no dead-letter queue or replay, and the outbox row is already marked published, so it won't be re-sent automatically. That is a known gap."

### Q6. What does the sweeper do and why is it safe?
**Say:** "Every 60 seconds it takes up to 50 `PENDING_PAYMENT` orders whose reservation ended more than 2 minutes ago. If there is a pending Stripe session it closes or reads it first. Paid means apply the payment, open means skip, expired or no session means expire the order and release stock. Every state change is a conditional update, so two workers can't both release the same stock."

### Q7. Two worker instances are running. What breaks?
**Say:** "Nothing incorrect. The sweeper uses conditional updates. The outbox poller may publish the same row from both, but the same `jobId` dedupes it. The cost is duplicated work, and `attempts` can be counted twice. The overlap flags are per process, so they don't coordinate instances."
**Alternative to mention:** `FOR UPDATE SKIP LOCKED`.

### Q8. What are the weaknesses?
**Say:** "One poison outbox row can block later rows because the batch stops at the first error. Failed email jobs have no dead-letter handling. The outbox table has no cleanup. There are no metrics or alerts in code. Also, I found that a paid-but-mismatched order could be re-processed by the sweeper every minute." (See Section 7.)
**Warning:** the last one is from my reading of the code; verify before presenting it as fact.

### Q9. How would you scale it?
**Say (grounded):** "Increase `concurrency` (currently 3) for email, raise batch sizes (25 outbox, 50 sweeper), or run more worker instances, which the conditional updates allow. Beyond that I would split the sweeper and email consumer into separate processes and use `SKIP LOCKED` for the outbox."
**Not confirmed:** real throughput or load numbers.

### Q10. How is it tested?
**Say:** "The sweeper has integration tests with a fake Stripe covering every session state and the grace period. The local queue has unit tests. The outbox poller, the email handler and the transports have no tests that I could find, and tests never hit real Redis."

### Q11. Why `setInterval` and not a cron or BullMQ repeatable jobs?
**Say:** "Simplicity, with an overlap flag. The trade-off is each instance runs its own timer. I don't have a documented reason from the code for this choice, so I'd say that it looks like a simplicity trade-off."
**Warning:** rationale is inference.

### Q12. What did you build here?
**Say:** "[add your exact contribution]"

---

## 13. Complete revision kit

### A. One-page flow recap

1. **Write:** API transaction inserts `OutboxEvent` (`sourceId`, `eventType`, `payload`) with its data (`createUser`, `createOrderWithReservation`, `finalizePaymentAndStockAtomic`).
2. **Boot:** `email.worker.ts` starts `Worker('ecommerce-events', concurrency 3)`, a 3 s outbox timer, a 60 s sweeper timer plus one run at start.
3. **Publish:** `flushOutboxBatch(25)` → `bullMqQueueService.publish(type, payload, outbox.id)` → `queue.add` (4 attempts, exponential 1 s) → set `publishedAt`. On error: record `lastError`, `break`.
4. **Consume:** `processEmailJob` finds the email (payload, `userId`, or `orderId`), maps `job.name` to a subject, calls `deliver` with `idempotencyKey = job.id`.
5. **Send:** `deliver` uses `log` (dev, throws in production) or `webhook` (POST, bearer key, 10 s timeout).
6. **Sweep:** `expireStaleOrders` → `findExpiredPendingOrders(now−2min, 50)` → ask Stripe → `applyPaidSession` or `expireOrderAndReleaseStock`. Returns `{expired, recoveredPaid, skipped}`.
7. **Stop:** `SIGTERM` → clear timers → close worker, queue, Prisma.

### B. Visual maps

```mermaid
mindmap
  root((Worker process))
    Outbox poller
      3s
      25 rows
      publishedAt
      sourceId unique
      break on error
    BullMQ
      ecommerce-events
      jobId = outbox id
      4 attempts
      backoff 1s
    Email worker
      concurrency 3
      recipient lookup
      subjectMap
      log or webhook
      idempotency-key
    Sweeper
      60s + startup
      50 orders
      2 min grace
      asks Stripe first
      conditional updates
    Gaps
      no DLQ
      no metrics
      no outbox cleanup
```

```mermaid
flowchart TD
  A[API tx writes OutboxEvent] --> B[Poller every 3s]
  B -->|Redis ok| C[BullMQ job]
  B -->|Redis down| B2[attempts+1, lastError, stop batch]
  B2 --> B
  C --> D[processEmailJob]
  D -->|ok| E[Email sent]
  D -->|error| F{attempt < 4?}
  F -- yes --> G[backoff and retry] --> D
  F -- no --> H[Failed set, no replay]
  I[Sweeper every 60s] --> J{Stripe session?}
  J -- paid --> K[apply payment]
  J -- open --> L[skip]
  J -- expired or none --> M[expire order, release stock]
```

### C. Key components and data

- **Components:** `emailWorker`, `flushOutboxBatch`, `BullMqQueueService`, `processEmailJob`, `deliver`, `expireStaleOrders`, `expireOrderAndReleaseStock`.
- **Fields:** `OutboxEvent.{id, sourceId, eventType, payload, publishedAt, attempts, lastError}`; BullMQ `jobId` = outbox `id`; job name = `eventType`; `idempotencyKey` = job id.
- **Event types:** `USER_REGISTERED`, `ORDER_CREATED`, `PAYMENT_CONFIRMED`.
- **Constants:** 3 s, 25, 60 s, 50, 2 min, concurrency 3, attempts 4, backoff 1 s, timeout 10 s, keep 500.
- **Env:** `EMAIL_TRANSPORT` (`log` default), `EMAIL_API_URL`, `EMAIL_API_KEY`, `REDIS_URL`.

### D. Failure and recovery recap

| Failure | Handling | Recovery |
| --- | --- | --- |
| Redis down | Row stays unpublished | Auto, next 3 s tick |
| Provider error | BullMQ 4 attempts | After that: **not confirmed** (no DLQ, no replay) |
| Poison outbox row | Not handled | **Not confirmed**; manual |
| Worker crash | Unpublished rows and timers resume on restart; sweeper runs at start | Auto |
| Worker down | Nothing runs | Manual restart; no health check in code |
| Stripe down | Sweeper skips orders | Auto next run |
| Mismatched paid order | Re-visited every minute | Manual fix (Section 7 item 3) |

### E. Five facts to remember

1. The API never publishes to Redis for user, order or payment events; the worker does, from the `OutboxEvent` table.
2. The row id is the BullMQ `jobId`, and the job id is the email idempotency key. Delivery is at-least-once.
3. After the outbox stamps `publishedAt`, a failing email job gets only 4 BullMQ attempts. No dead-letter queue, no replay.
4. The sweeper runs every 60 s and once at startup, and asks Stripe before releasing any stock.
5. `EMAIL_TRANSPORT=log` (the default) sends nothing and throws in production, so production needs `webhook`.

### F. Active-recall quiz

1. Why does the API write an `OutboxEvent` instead of calling the queue?
2. What makes a duplicate enqueue harmless?
3. What happens to the rest of the batch when one publish fails?
4. Where does `processEmailJob` get the recipient email for `PAYMENT_CONFIRMED`?
5. What happens to a job on its 4th failure, and does the outbox resend it?
6. What does the sweeper do when Stripe says the session is still `open`?
7. Name two protections that make several worker instances safe.
8. What does `EMAIL_TRANSPORT=log` do in production?

#### Check your answers

1. So the event and the data commit together, and the API doesn't depend on Redis being up.
2. The outbox row id is used as BullMQ `jobId`, so BullMQ ignores an add with an id that already exists. The email call also has an idempotency key.
3. The batch stops (`break`); the failed row records `attempts` and `lastError`; the remaining rows wait for the next tick.
4. The payload has `orderId` but no email or `userId`, so it queries `order.user.email` by `orderId`.
5. It stays in BullMQ's failed set (up to 500 kept). The outbox row is already published, so nothing resends it. No dead-letter handling exists.
6. It skips the order (`skipped++`) and leaves the stock reserved.
7. Conditional updates (`WHERE status = 'PENDING_PAYMENT'`, `WHERE reservedQuantity >= q`), and the idempotent `applyPaidSession`. Also BullMQ `jobId` dedupe for the outbox.
8. In production it throws "Log email transport cannot deliver production emails", so jobs fail; in other environments it only logs `SIMULATED EMAIL ONLY - NOT SENT`.

### G. Interview refresh

**30 seconds:** "A separate worker process does three things. It polls the `OutboxEvent` table every 3 seconds and publishes rows to a BullMQ queue. It consumes that queue and sends emails, with 4 retries and an idempotency key. And every 60 seconds it expires abandoned orders and releases stock, after checking Stripe so it never releases paid stock."

**1 minute:** Use Section 2.

**Likely follow-ups**

1. *Why outbox?* Atomic with the business transaction; survives Redis outage; at-least-once; `sourceId` and `jobId` dedupe.
2. *What if the email provider is down for an hour?* 4 attempts over a few seconds, then the job fails and stays in the failed set. No replay. Honest gap; fix with a DLQ or a longer backoff.
3. *Can you run more than one worker?* Yes, state changes are conditional and `jobId` dedupes; cost is duplicate work and no shared lock. Could improve with `SKIP LOCKED`.

---

## 14. Accuracy and open questions

| Open question | Where to confirm |
| --- | --- |
| Total retry window: BullMQ backoff for 4 attempts is a few seconds; exact timing is library behaviour | BullMQ docs / a test against Redis |
| Whether BullMQ emits `failed` on every attempt | BullMQ docs; not shown in this repo |
| Whether the email provider honours `idempotency-key` | Provider docs; adapter not in this repo |
| Real production value of `EMAIL_TRANSPORT` and whether any provider is configured | Deployment config / secrets store |
| Number of worker instances and resources in production | `docs/operations/aws-deployment.md` (recommends a separate ECS task; actual deployment not visible) |
| Alerts on outbox age and failed jobs | Monitoring config; recommended in `failure-scenarios.md`, not in code |
| Retention or cleanup of `OutboxEvent` and Redis job history | Not in code (`queue.md` says not implemented) |
| Worker health or liveness check | Not in `docker-compose.yml` or code |
| Whether the reconciliation loop (Section 7 item 3) really occurs | Reproduce: amount-mismatch fixture, then run `expireStaleOrders` twice |
| Whether a poison outbox row can happen in practice | Reproduce with a payload BullMQ rejects; no evidence in code |
| TLS and auth to Redis in production | `REDIS_URL` value; `redisQueueConnection` has no `tls` option |
| Behaviour of in-flight poll/sweep during shutdown | Test by sending `SIGTERM` mid-run |
| CI configuration | `.github/workflows/ci.yml` was present earlier in the repo root but is not in `ecommerce-platform/be`; Not confirmed where it lives now |
| Your personal contribution | **[add your exact contribution]** |

**Files read for this document:** `src/workers/email.worker.ts`, `src/common/queue/*`, `src/common/queue.ts`, `src/modules/payments/order-expiry.service.ts`, `payment.constants.ts`, the outbox writers in `auth.repository.ts`, `order.repository.ts`, `payment.repository.ts`, `auth.service.ts` (the `registerUser` part), `src/server.ts`, `src/config/redis.ts`, `Dockerfile`, `docker-compose.yml`, `docs/infrastructure/queue.md`, `docs/operations/failure-scenarios.md`, the outbox migration, and `src/tests/queue.test.ts`. I did not run the worker, Redis or the tests.
