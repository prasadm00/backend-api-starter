import type Stripe from "stripe";
import {
  findOrderById,
  expireOrderAndReleaseStock,
} from "../orders/order.repository.js";
import {
  createPendingPayment,
  findPaymentByOrderId,
  finalizePaymentAndStockAtomic,
  recordReconciliationEvent,
} from "./payment.repository.js";
import {
  createStripeCheckoutSession,
  constructStripeEvent,
  retrieveCheckoutSession,
  expireCheckoutSession,
} from "./stripe.service.js";
import { MIN_RESERVATION_MINUTES_FOR_CHECKOUT } from "./payment.constants.js";
import {
  ForbiddenError,
  NotFoundError,
  BadRequestError,
  ConflictError,
  ReconciliationRequiredError,
} from "../../errors/AppError.js";
import { logger } from "../../common/logger.js";

/*
 * Payment business rules: who may pay, when, and how Stripe events change an order.
 * HTTP concerns live in the controller, database work in the repositories, and
 * Stripe API calls in `stripe.service.ts`.
 *
 * Order lifecycle driven from here:
 *   PENDING_PAYMENT ──paid session──────────────────▶ PAID
 *   PENDING_PAYMENT ──session expired / failed──────▶ EXPIRED (stock released)
 *   PENDING_PAYMENT ──reservation over (sweeper)────▶ EXPIRED (after asking Stripe)
 */

/** Stripe events this service acts on. Anything else is acknowledged and ignored. */
const PAID_EVENTS = new Set([
  "checkout.session.completed",
  "checkout.session.async_payment_succeeded",
]);
const UNPAID_CLOSED_EVENTS = new Set([
  "checkout.session.expired",
  "checkout.session.async_payment_failed",
]);

/** What happened to one paid session; returned to Stripe and to the sweeper. */
export type PaidSessionResult =
  | { processed: true; duplicate: boolean }
  | { processed: true; awaitingPayment: true }
  | { processed: false; needsReconciliation: true; orderId: string };

/**
 * Starts payment for an order by creating (or reusing) a Stripe Checkout session.
 *
 * Checks, in order: the order exists, belongs to the caller, is still
 * PENDING_PAYMENT, and has enough reservation time left for a Stripe session.
 * If an open session already exists it is reused, so double-clicks or retries
 * never create a second session. If the previous session has ended unpaid, the
 * order is expired here (stock released) so the customer can simply order again.
 *
 * @returns The Stripe-hosted `checkoutUrl` to redirect the customer to, and the `sessionId`.
 * @throws {NotFoundError} 404 order not found.
 * @throws {ForbiddenError} 403 order belongs to another user.
 * @throws {BadRequestError} 400 order is not pending payment.
 * @throws {ConflictError} 409 not enough reservation time, the previous session
 *   expired (order now EXPIRED), or the order was already paid.
 */
export async function initiateCheckout(
  orderId: string,
  userId: string,
  userEmail: string,
) {
  logger.info({ orderId, userId }, "Checkout requested");

  const order = await findOrderById(orderId);
  if (!order) {
    logger.warn({ orderId, userId }, "Checkout rejected: order not found");
    throw new NotFoundError("Order not found");
  }
  if (order.userId !== userId) {
    logger.warn(
      { orderId, userId, ownerId: order.userId },
      "Checkout rejected: order belongs to another user",
    );
    throw new ForbiddenError("Cannot checkout another user's order");
  }
  if (order.status !== "PENDING_PAYMENT") {
    logger.warn(
      { orderId, userId, orderStatus: order.status },
      "Checkout rejected: order is not pending payment",
    );
    throw new BadRequestError("Order is not pending payment");
  }

  // An existing session is checked before the time rule: reusing an open session is
  // always fine, because Stripe already enforces that session's own expiry.
  const current = await findPaymentByOrderId(order.id);
  if (current?.stripeSessionId && current.status === "PENDING") {
    const session = await retrieveCheckoutSession(current.stripeSessionId);
    if (session.status === "open" && session.url) {
      logger.info(
        { orderId, userId, sessionId: session.id },
        "Reusing existing open Stripe Checkout session",
      );
      return { checkoutUrl: session.url, sessionId: session.id };
    }
    if (session.status === "complete") {
      // Paid, but our webhook hasn't landed yet. Apply it now rather than waiting.
      await applyPaidSession(session, {
        eventId: `checkout-reconcile:${session.id}`,
        eventType: "reconcile.checkout_request",
      });
      throw new ConflictError(
        "Payment for this order was already received; check the payment status",
      );
    }
    if (session.status !== "expired") {
      // e.g. "open" but without a URL: still payable, so never release stock here.
      throw new ConflictError(
        "Checkout session is temporarily unavailable; try again shortly",
      );
    }
    // Session expired unpaid: it can never be paid, so release the stock now
    // instead of leaving the order stuck until the sweeper runs.
    await expireOrderAndReleaseStock(order.id);
    logger.warn(
      { orderId, userId, sessionId: current.stripeSessionId },
      "Checkout rejected: previous Stripe session expired; order expired and stock released",
    );
    throw new ConflictError(
      "Checkout session expired and the order was released; create a new order",
    );
  }

  // The Stripe session must end before the reservation does (see payment.constants.ts).
  if (
    order.expiresAt.getTime() <=
    Date.now() + MIN_RESERVATION_MINUTES_FOR_CHECKOUT * 60_000
  ) {
    logger.warn(
      {
        orderId,
        userId,
        expiresAt: order.expiresAt,
        minutesLeft: Math.floor(
          (order.expiresAt.getTime() - Date.now()) / 60_000,
        ),
        requiredMinutes: MIN_RESERVATION_MINUTES_FOR_CHECKOUT,
      },
      "Checkout rejected: not enough reservation time left",
    );
    throw new ConflictError(
      "Not enough reservation time remains for Checkout; create a new order",
    );
  }

  const session = await createStripeCheckoutSession({
    orderId: order.id,
    userId,
    userEmail,
    currency: order.currency,
    expiresAt: order.expiresAt,
    items: order.items.map((item) => ({
      name: item.product.name,
      quantity: item.quantity,
      unitPrice: item.unitPrice.toNumber(),
    })),
  });
  await createPendingPayment({
    orderId: order.id,
    amount: order.totalAmount,
    currency: order.currency,
    stripeSessionId: session.sessionId,
  });
  logger.info(
    {
      orderId,
      userId,
      sessionId: session.sessionId,
      amount: order.totalAmount.toString(),
      currency: order.currency,
    },
    "Pending payment recorded; awaiting Stripe webhook",
  );
  return { checkoutUrl: session.sessionUrl, sessionId: session.sessionId };
}

/**
 * Makes sure an order's Stripe Checkout can no longer be paid, so its stock can be
 * released safely (used before cancelling an order).
 *
 * The caller MUST have already checked that the caller owns the order (or is admin):
 * this function closes the session on Stripe's side.
 *
 * @returns `checkoutClosed: true` if there was a pending session and it is now closed.
 * @throws {ConflictError} 409 when the customer already paid; the payment is applied
 *   and the order must not be cancelled.
 */
export async function closeCheckoutForOrder(orderId: string) {
  const payment = await findPaymentByOrderId(orderId);
  if (!payment?.stripeSessionId || payment.status !== "PENDING") {
    return { checkoutClosed: false };
  }
  const session = await expireCheckoutSession(payment.stripeSessionId);
  if (session.status === "open") {
    // Stripe refused to expire it and it is still payable: do not release stock.
    throw new ConflictError(
      "Checkout is still open and could not be closed; try again shortly",
    );
  }
  if (session.status === "complete") {
    await applyPaidSession(session, {
      eventId: `cancel-reconcile:${session.id}`,
      eventType: "reconcile.cancel_request",
    });
    logger.warn(
      { orderId, sessionId: session.id },
      "Cancel rejected: customer already paid this order",
    );
    throw new ConflictError(
      "This order has already been paid and cannot be cancelled",
    );
  }
  return { checkoutClosed: true };
}

/**
 * Returns the trusted, server-side status of an order and its latest payment.
 *
 * @param roles Caller's roles; `ADMIN` may read any order, others only their own.
 * @returns `paymentStatus: "NONE"` when checkout has never been started.
 * @throws {NotFoundError} 404 when the order doesn't exist.
 * @throws {ForbiddenError} 403 when the caller is neither the owner nor an admin.
 */
export async function getPaymentStatus(
  orderId: string,
  userId: string,
  roles: string[] = [],
) {
  const order = await findOrderById(orderId);
  if (!order) {
    logger.warn(
      { orderId, userId },
      "Payment status rejected: order not found",
    );
    throw new NotFoundError("Order not found");
  }
  if (order.userId !== userId && !roles.includes("ADMIN")) {
    logger.warn(
      { orderId, userId, ownerId: order.userId },
      "Payment status rejected: not the owner and not an admin",
    );
    throw new ForbiddenError("Cannot view another user's payment");
  }
  const payment = await findPaymentByOrderId(orderId);
  logger.debug(
    {
      orderId,
      userId,
      orderStatus: order.status,
      paymentStatus: payment?.status ?? "NONE",
    },
    "Payment status read",
  );
  return {
    orderId: order.id,
    orderStatus: order.status,
    totalAmount: order.totalAmount.toString(),
    currency: order.currency,
    paymentStatus: payment?.status ?? "NONE",
    paymentDetails: payment
      ? { id: payment.id, status: payment.status, createdAt: payment.createdAt }
      : null,
  };
}

/**
 * Handles one Stripe webhook delivery.
 *
 * - Paid sessions (`completed`, `async_payment_succeeded`) mark the order PAID.
 * - Sessions that ended unpaid (`expired`, `async_payment_failed`) expire the order
 *   and release its stock immediately.
 * - Every other event type is acknowledged and ignored, so Stripe stops retrying.
 *
 * Returning normally means HTTP 200 (Stripe won't retry). Throwing means Stripe
 * retries later, which is only done for errors a retry could fix.
 *
 * @throws {UnauthorizedError} 401 on a missing/invalid signature.
 * @throws {BadRequestError} 400 when the session lacks matching order/amount fields.
 * @throws {ConflictError} 409 for transient conflicts (Stripe retries).
 */
export async function processStripeWebhook(rawBody: Buffer, signature: string) {
  const event = constructStripeEvent(rawBody, signature);
  logger.info(
    { eventId: event.id, eventType: event.type },
    "Verified Stripe event",
  );

  const isPaidEvent = PAID_EVENTS.has(event.type);
  const isClosedEvent = UNPAID_CLOSED_EVENTS.has(event.type);
  if (!isPaidEvent && !isClosedEvent) {
    logger.debug(
      { eventId: event.id, eventType: event.type },
      "Stripe event ignored: type is not handled",
    );
    return { processed: true, ignoredType: event.type };
  }

  const session = event.data.object as Stripe.Checkout.Session;
  if (session.object !== "checkout.session") {
    logger.warn(
      { eventId: event.id, objectType: session.object },
      "Stripe event rejected: unexpected object type",
    );
    throw new BadRequestError("Unexpected Stripe event object");
  }

  if (isClosedEvent) return handleSessionClosedUnpaid(session, event);
  return applyPaidSession(session, {
    eventId: event.id,
    eventType: event.type,
  });
}

/**
 * Applies a paid Checkout session to its order. Shared by the webhook, the
 * expiry sweeper and checkout/cancel requests that discover a payment first.
 *
 * Idempotent: `eventId` is recorded once; a second call for the same order (even
 * with a different id) is detected as "already paid" and touches nothing.
 *
 * Failures that a retry cannot fix are recorded as NEEDS_RECONCILIATION and
 * returned (not thrown), so Stripe stops retrying and an operator can act.
 *
 * @param source.eventId Stripe event id, or a synthetic id for non-webhook callers.
 * @throws {BadRequestError} 400 when the session lacks matching order/amount fields.
 * @throws {ConflictError} 409 for transient conflicts; callers should retry.
 */
export async function applyPaidSession(
  session: Stripe.Checkout.Session,
  source: { eventId: string; eventType: string },
): Promise<PaidSessionResult> {
  const { eventId, eventType } = source;

  // Card-only Checkout: anything but "paid" means no money has been captured yet.
  if (session.payment_status !== "paid") {
    logger.info(
      { eventId, sessionId: session.id, paymentStatus: session.payment_status },
      "Stripe session completed but not paid yet; nothing changed",
    );
    return { processed: true, awaitingPayment: true };
  }

  const orderId = requireMatchingOrderId(session, eventId);
  if (!session.amount_total || !session.currency) {
    logger.warn(
      {
        eventId,
        sessionId: session.id,
        hasAmount: Boolean(session.amount_total),
        hasCurrency: Boolean(session.currency),
      },
      "Stripe event rejected: session missing amount or currency",
    );
    throw new BadRequestError(
      "Checkout session missing matching order or payment fields",
    );
  }

  logger.info(
    {
      eventId,
      orderId,
      sessionId: session.id,
      amountTotal: session.amount_total,
      currency: session.currency,
    },
    "Finalizing paid Checkout session",
  );

  let result;
  try {
    result = await finalizePaymentAndStockAtomic({
      providerEventId: eventId,
      eventType,
      orderId,
      stripeSessionId: session.id,
      ...(typeof session.payment_intent === "string"
        ? { stripePaymentIntentId: session.payment_intent }
        : {}),
      amountTotal: session.amount_total,
      currency: session.currency,
    });
  } catch (error) {
    if (error instanceof ReconciliationRequiredError) {
      // Money was captured but can't be applied. Record it durably and answer 200:
      // retrying for days would not help, and the row is what operators work from.
      await recordReconciliationEvent({
        providerEventId: eventId,
        eventType,
        orderId,
        errorMessage: error.message,
      });
      logger.error(
        {
          eventId,
          orderId,
          sessionId: session.id,
          paymentIntent: session.payment_intent,
          amountTotal: session.amount_total,
          currency: session.currency,
          reason: error.message,
        },
        "PAYMENT NEEDS RECONCILIATION: captured payment could not be applied; refund or fix manually",
      );
      return { processed: false, needsReconciliation: true, orderId };
    }
    // Possibly transient (DB down, race): rethrow so Stripe retries the delivery.
    logger.error(
      { err: error, eventId, orderId, sessionId: session.id },
      "Failed to apply paid Stripe session; transaction rolled back, will be retried",
    );
    throw error;
  }

  if (result.alreadyProcessed) {
    logger.info(
      { eventId, orderId },
      "Stripe payment already applied; duplicate ignored",
    );
  } else {
    logger.info(
      {
        eventId,
        orderId,
        sessionId: session.id,
        paymentId: result.payment?.id,
      },
      "Payment confirmed: order marked PAID, stock converted to sale, confirmation queued",
    );
  }
  // Confirmation email is committed to the transactional outbox with the payment.
  return { processed: true, duplicate: result.alreadyProcessed };
}

/**
 * A session ended without payment (expired, or an async payment failed): the order
 * can no longer be paid, so expire it and release its stock now.
 *
 * Idempotent through the conditional status update; a no-op if the order was
 * already paid, cancelled or expired.
 */
async function handleSessionClosedUnpaid(
  session: Stripe.Checkout.Session,
  event: Stripe.Event,
) {
  const orderId = requireMatchingOrderId(session, event.id);
  const { expired } = await expireOrderAndReleaseStock(orderId);
  logger.info(
    { eventId: event.id, eventType: event.type, orderId, expired },
    expired
      ? "Stripe session ended unpaid: order expired and stock released"
      : "Stripe session ended unpaid: order was no longer pending; nothing changed",
  );
  return { processed: true, orderExpired: expired };
}

/**
 * Reads the order id we stored on the session, insisting that both copies agree
 * (`metadata.orderId` and `client_reference_id`) before trusting it.
 *
 * @throws {BadRequestError} 400 when they are missing or differ.
 */
function requireMatchingOrderId(
  session: Stripe.Checkout.Session,
  eventId: string,
): string {
  const orderId = session.metadata?.orderId;
  if (!orderId || orderId !== session.client_reference_id) {
    logger.warn(
      {
        eventId,
        sessionId: session.id,
        hasOrderId: Boolean(orderId),
        orderIdMatchesReference: orderId === session.client_reference_id,
      },
      "Stripe event rejected: session order reference missing or mismatched",
    );
    throw new BadRequestError(
      "Checkout session missing matching order or payment fields",
    );
  }
  return orderId;
}
