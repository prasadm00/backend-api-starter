/**
 * Payment flow integration tests (real PostgreSQL, no Stripe network calls).
 *
 * Webhooks are signed locally with Stripe's own test helper, so they go through the
 * exact same signature verification as production. Sweeper tests inject a fake
 * Stripe "close session" function and use a clock in the year 2000, so only the
 * fixtures created here can ever be picked up, never real data in the dev database.
 */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import Stripe from "stripe";

// Must be set before the app (and env.ts) load. dotenv never overrides existing vars,
// so these test values win over any real keys in .env.
const WEBHOOK_SECRET = "whsec_test_payments_integration_secret";
process.env.STRIPE_WEBHOOK_SECRET = WEBHOOK_SECRET;
process.env.STRIPE_SECRET_KEY = "sk_test_dummy_key_for_offline_tests";

const { default: app } = await import("../app.js");
const { prisma } = await import("../config/prisma.js");
const { testRequest } = await import("./testHelper.js");
const { expireStaleOrders } = await import(
  "../modules/payments/order-expiry.service.js"
);
const { cancelOrderAndReleaseStock } = await import(
  "../modules/orders/order.repository.js"
);
const constants = await import("../modules/payments/payment.constants.js");
const { bullMqQueueService } = await import(
  "../common/queue/bullmqQueue.service.js"
);
const { disconnectRedis } = await import("../config/redis.js");

const stripe = new Stripe("sk_test_dummy_key_for_offline_tests");
const LONG_AGO = new Date("2000-01-01T00:00:00Z"); // "expired" for sweeper tests
const SWEEP_NOW = new Date("2000-01-01T01:00:00Z");

let dbAvailable = false;
let userId = "";
const created = {
  users: [] as string[],
  products: [] as string[],
  orders: [] as string[],
  sessions: [] as string[],
};

before(async () => {
  try {
    await prisma.$queryRawUnsafe("SELECT 1");
    dbAvailable = true;
  } catch {
    return;
  }
  const user = await prisma.user.create({
    data: { email: `payments-${randomUUID()}@example.com`, passwordHash: "x" },
  });
  userId = user.id;
  created.users.push(user.id);
});

after(async () => {
  if (dbAvailable) {
    // Payments and orders are Restrict-protected, so delete children first.
    await prisma.paymentEvent.deleteMany({
      where: { orderId: { in: created.orders } },
    });
    await prisma.paymentEvent.deleteMany({
      where: { providerEventId: { contains: "evt_paytest_" } },
    });
    for (const s of created.sessions) {
      await prisma.paymentEvent.deleteMany({
        where: { providerEventId: { endsWith: s } },
      });
    }
    await prisma.outboxEvent.deleteMany({
      where: {
        sourceId: { in: created.orders.map((id) => `payment:${id}:confirmed`) },
      },
    });
    await prisma.payment.deleteMany({
      where: { orderId: { in: created.orders } },
    });
    await prisma.order.deleteMany({ where: { id: { in: created.orders } } });
    await prisma.product.deleteMany({ where: { id: { in: created.products } } });
    await prisma.user.deleteMany({ where: { id: { in: created.users } } });
  }
  await bullMqQueueService.close();
  await disconnectRedis();
  await prisma.$disconnect();
});

/** Creates a product with stock already reserved for one PENDING_PAYMENT order. */
async function createOrderFixture(opts: {
  quantity?: number;
  unitPrice?: string;
  expiresAt?: Date;
  status?: "PENDING_PAYMENT" | "EXPIRED" | "PAID";
  withPayment?: boolean;
} = {}) {
  const quantity = opts.quantity ?? 2;
  const unitPrice = opts.unitPrice ?? "10.00";
  const total = (Number(unitPrice) * quantity).toFixed(2);
  const product = await prisma.product.create({
    data: {
      name: `Pay test ${randomUUID().slice(0, 8)}`,
      description: "payments integration test",
      price: unitPrice,
      currency: "USD",
      createdBy: userId,
      inventory: {
        create: {
          availableQuantity: 5,
          reservedQuantity: opts.status === "EXPIRED" ? 0 : quantity,
        },
      },
    },
  });
  created.products.push(product.id);
  const order = await prisma.order.create({
    data: {
      userId,
      status: opts.status ?? "PENDING_PAYMENT",
      totalAmount: total,
      currency: "USD",
      expiresAt: opts.expiresAt ?? new Date(Date.now() + 60 * 60_000),
      items: {
        create: [
          { productId: product.id, quantity, unitPrice, lineTotal: total },
        ],
      },
    },
  });
  created.orders.push(order.id);
  const sessionId = `cs_test_${randomUUID().replace(/-/g, "")}`;
  created.sessions.push(sessionId);
  if (opts.withPayment !== false) {
    await prisma.payment.create({
      data: {
        orderId: order.id,
        amount: total,
        currency: "USD",
        stripeSessionId: sessionId,
        status: "PENDING",
      },
    });
  }
  return {
    orderId: order.id,
    productId: product.id,
    sessionId,
    quantity,
    amountCents: Math.round(Number(total) * 100),
  };
}

/** A Checkout session object shaped like Stripe's, for one fixture order. */
function sessionObject(
  f: { orderId: string; sessionId: string; amountCents: number },
  overrides: Record<string, unknown> = {},
) {
  return {
    id: f.sessionId,
    object: "checkout.session",
    status: "complete",
    payment_status: "paid",
    client_reference_id: f.orderId,
    metadata: { orderId: f.orderId, userId },
    amount_total: f.amountCents,
    currency: "usd",
    payment_intent: `pi_test_${f.sessionId.slice(-12)}`,
    ...overrides,
  } as unknown as Stripe.Checkout.Session;
}

/** Signs and posts a webhook exactly as Stripe would. */
async function postWebhook(
  type: string,
  object: unknown,
  eventId = `evt_paytest_${randomUUID()}`,
) {
  const payload = JSON.stringify({
    id: eventId,
    object: "event",
    type,
    data: { object },
  });
  const signature = stripe.webhooks.generateTestHeaderString({
    payload,
    secret: WEBHOOK_SECRET,
  });
  const res = await testRequest(app)
    .post("/api/v1/webhooks/stripe")
    .set("content-type", "application/json")
    .set("stripe-signature", signature)
    .send(Buffer.from(payload));
  return { res, eventId };
}

async function state(f: { orderId: string; productId: string }) {
  const order = await prisma.order.findUniqueOrThrow({
    where: { id: f.orderId },
  });
  const inventory = await prisma.inventory.findUniqueOrThrow({
    where: { productId: f.productId },
  });
  const payment = await prisma.payment.findFirst({
    where: { orderId: f.orderId },
  });
  return { order, inventory, payment };
}

describe("payment timing rules", () => {
  it("checkout needs Stripe's 30 min + 5 min end buffer + 1 min slack", () => {
    assert.equal(constants.MIN_RESERVATION_MINUTES_FOR_CHECKOUT, 36);
  });
  it("the Stripe session ends 5 minutes before the reservation", () => {
    const expiresAt = new Date("2030-01-01T12:00:00Z");
    assert.equal(
      constants.stripeSessionEndsAt(expiresAt).toISOString(),
      "2030-01-01T11:55:00.000Z",
    );
  });
});

describe("Stripe webhook processing", () => {
  it("rejects a payload signed with the wrong secret", async (t) => {
    if (!dbAvailable) return t.skip("PostgreSQL not reachable");
    const payload = JSON.stringify({ id: "evt_forged", type: "x", data: {} });
    const res = await testRequest(app)
      .post("/api/v1/webhooks/stripe")
      .set("content-type", "application/json")
      .set(
        "stripe-signature",
        stripe.webhooks.generateTestHeaderString({
          payload,
          secret: "whsec_wrong_secret",
        }),
      )
      .send(Buffer.from(payload));
    assert.equal(res.status, 401);
  });

  it("marks the order PAID, converts reserved stock to a sale and queues the email", async (t) => {
    if (!dbAvailable) return t.skip("PostgreSQL not reachable");
    const f = await createOrderFixture();
    const { res } = await postWebhook(
      "checkout.session.completed",
      sessionObject(f),
    );
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.deepEqual(res.body.result, { processed: true, duplicate: false });

    const s = await state(f);
    assert.equal(s.order.status, "PAID");
    assert.equal(s.payment?.status, "COMPLETED");
    assert.equal(s.inventory.reservedQuantity, 0);
    assert.equal(s.inventory.availableQuantity, 5); // sold stock never comes back
    const outbox = await prisma.outboxEvent.findUnique({
      where: { sourceId: `payment:${f.orderId}:confirmed` },
    });
    assert.equal(outbox?.eventType, "PAYMENT_CONFIRMED");
  });

  it("ignores a redelivered event and a second event for an already-paid order", async (t) => {
    if (!dbAvailable) return t.skip("PostgreSQL not reachable");
    const f = await createOrderFixture();
    const first = await postWebhook(
      "checkout.session.completed",
      sessionObject(f),
    );
    const replay = await postWebhook(
      "checkout.session.completed",
      sessionObject(f),
      first.eventId,
    );
    const other = await postWebhook(
      "checkout.session.async_payment_succeeded",
      sessionObject(f),
    );
    assert.equal(replay.res.status, 200);
    assert.equal(replay.res.body.result.duplicate, true);
    assert.equal(other.res.status, 200);
    assert.equal(other.res.body.result.duplicate, true);
    const s = await state(f);
    assert.equal(s.inventory.reservedQuantity, 0, "stock released only once");
    assert.equal(s.inventory.availableQuantity, 5);
  });

  it("accepts a payment that arrives after expiresAt while stock is still reserved", async (t) => {
    if (!dbAvailable) return t.skip("PostgreSQL not reachable");
    const f = await createOrderFixture({
      expiresAt: new Date(Date.now() - 60_000),
    });
    const { res } = await postWebhook(
      "checkout.session.completed",
      sessionObject(f),
    );
    assert.equal(res.status, 200, JSON.stringify(res.body));
    assert.equal((await state(f)).order.status, "PAID");
  });

  it("records an amount mismatch for reconciliation, answers 200 and changes nothing", async (t) => {
    if (!dbAvailable) return t.skip("PostgreSQL not reachable");
    const f = await createOrderFixture();
    const { res, eventId } = await postWebhook(
      "checkout.session.completed",
      sessionObject(f, { amount_total: f.amountCents - 1 }),
    );
    assert.equal(res.status, 200);
    assert.equal(res.body.result.needsReconciliation, true);
    const record = await prisma.paymentEvent.findUnique({
      where: { providerEventId: eventId },
    });
    assert.equal(record?.processingStatus, "NEEDS_RECONCILIATION");
    assert.equal(record?.orderId, f.orderId);
    assert.match(record?.errorMessage ?? "", /amount or currency/);
    const s = await state(f);
    assert.equal(s.order.status, "PENDING_PAYMENT");
    assert.equal(s.inventory.reservedQuantity, f.quantity);
  });

  it("flags a payment for an order that was already expired", async (t) => {
    if (!dbAvailable) return t.skip("PostgreSQL not reachable");
    const f = await createOrderFixture({ status: "EXPIRED" });
    const { res } = await postWebhook(
      "checkout.session.completed",
      sessionObject(f),
    );
    assert.equal(res.status, 200);
    assert.equal(res.body.result.needsReconciliation, true);
    assert.equal((await state(f)).order.status, "EXPIRED");
  });

  it("does nothing for a completed session that is not paid yet", async (t) => {
    if (!dbAvailable) return t.skip("PostgreSQL not reachable");
    const f = await createOrderFixture();
    const { res } = await postWebhook(
      "checkout.session.completed",
      sessionObject(f, { payment_status: "unpaid" }),
    );
    assert.equal(res.status, 200);
    assert.equal(res.body.result.awaitingPayment, true);
    assert.equal((await state(f)).order.status, "PENDING_PAYMENT");
  });

  it("expires the order and releases stock when the session expires unpaid", async (t) => {
    if (!dbAvailable) return t.skip("PostgreSQL not reachable");
    const f = await createOrderFixture();
    const expired = sessionObject(f, {
      status: "expired",
      payment_status: "unpaid",
    });
    const first = await postWebhook("checkout.session.expired", expired);
    const again = await postWebhook("checkout.session.expired", expired);
    assert.equal(first.res.status, 200);
    assert.equal(first.res.body.result.orderExpired, true);
    assert.equal(again.res.body.result.orderExpired, false, "idempotent");
    const s = await state(f);
    assert.equal(s.order.status, "EXPIRED");
    assert.equal(s.payment?.status, "FAILED");
    assert.equal(s.inventory.reservedQuantity, 0);
    assert.equal(s.inventory.availableQuantity, 5 + f.quantity, "released once");
  });

  it("acknowledges and ignores unrelated event types", async (t) => {
    if (!dbAvailable) return t.skip("PostgreSQL not reachable");
    const { res } = await postWebhook("customer.created", { id: "cus_1" });
    assert.equal(res.status, 200);
    assert.equal(res.body.result.ignoredType, "customer.created");
  });
});

describe("order expiry sweeper", () => {
  /** Fake Stripe: known sessions return a fixed state; anything else throws. */
  function fakeClose(states: Record<string, Partial<Stripe.Checkout.Session>>) {
    const calls: string[] = [];
    const closeSession = async (id: string) => {
      calls.push(id);
      const known = states[id];
      if (!known) throw new Error(`unexpected session ${id}`);
      return known as Stripe.Checkout.Session;
    };
    return { closeSession, calls };
  }

  it("handles every session state correctly in one batch", async (t) => {
    if (!dbAvailable) return t.skip("PostgreSQL not reachable");
    const noCheckout = await createOrderFixture({
      expiresAt: LONG_AGO,
      withPayment: false,
    });
    const paidOnStripe = await createOrderFixture({ expiresAt: LONG_AGO });
    const expiredOnStripe = await createOrderFixture({ expiresAt: LONG_AGO });
    const stillOpen = await createOrderFixture({ expiresAt: LONG_AGO });
    const stripeDown = await createOrderFixture({ expiresAt: LONG_AGO });

    const { closeSession } = fakeClose({
      [paidOnStripe.sessionId]: sessionObject(paidOnStripe),
      [expiredOnStripe.sessionId]: sessionObject(expiredOnStripe, {
        status: "expired",
        payment_status: "unpaid",
      }),
      [stillOpen.sessionId]: sessionObject(stillOpen, {
        status: "open",
        payment_status: "unpaid",
      }),
      // stripeDown.sessionId is unknown -> the fake throws like a network error
    });

    const result = await expireStaleOrders({ now: SWEEP_NOW, closeSession });
    assert.deepEqual(result, { expired: 2, recoveredPaid: 1, skipped: 2 });

    assert.equal((await state(noCheckout)).order.status, "EXPIRED");
    assert.equal(
      (await state(noCheckout)).inventory.availableQuantity,
      5 + noCheckout.quantity,
    );
    assert.equal((await state(paidOnStripe)).order.status, "PAID");
    assert.equal((await state(paidOnStripe)).inventory.availableQuantity, 5);
    assert.equal((await state(expiredOnStripe)).order.status, "EXPIRED");
    assert.equal((await state(expiredOnStripe)).payment?.status, "FAILED");
    // Never release stock while the customer could still pay, or while unsure.
    assert.equal((await state(stillOpen)).order.status, "PENDING_PAYMENT");
    assert.equal(
      (await state(stillOpen)).inventory.reservedQuantity,
      stillOpen.quantity,
    );
    assert.equal((await state(stripeDown)).order.status, "PENDING_PAYMENT");
  });

  it("leaves orders inside the grace period alone", async (t) => {
    if (!dbAvailable) return t.skip("PostgreSQL not reachable");
    const justEnded = await createOrderFixture({
      expiresAt: new Date(SWEEP_NOW.getTime() - 60_000), // 1 min ago, grace is 2
      withPayment: false,
    });
    const { closeSession } = fakeClose({});
    await expireStaleOrders({ now: SWEEP_NOW, closeSession });
    assert.equal((await state(justEnded)).order.status, "PENDING_PAYMENT");
  });
});

describe("cancelling during checkout", () => {
  it("is blocked until Stripe confirms the session is closed, then fails the payment", async (t) => {
    if (!dbAvailable) return t.skip("PostgreSQL not reachable");
    const f = await createOrderFixture();
    await assert.rejects(
      cancelOrderAndReleaseStock(f.orderId, userId, false),
      /Checkout was initiated/,
    );
    await cancelOrderAndReleaseStock(f.orderId, userId, false, {
      checkoutClosed: true,
    });
    const s = await state(f);
    assert.equal(s.order.status, "CANCELLED");
    assert.equal(s.payment?.status, "FAILED");
    assert.equal(s.inventory.availableQuantity, 5 + f.quantity);
    assert.equal(s.inventory.reservedQuantity, 0);
  });
});
