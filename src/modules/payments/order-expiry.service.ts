/**
 * Order expiry sweeper.
 *
 * Releases stock held by abandoned orders: PENDING_PAYMENT orders whose reservation
 * ended more than EXPIRY_GRACE_MINUTES ago. Runs periodically in the worker process.
 *
 * Golden rule: never release stock for an order the customer may have paid for.
 * If the order has a Stripe session, Stripe is asked first:
 *   - session paid      -> apply the payment (the webhook was missed or is late)
 *   - session open      -> close it on Stripe, then expire the order
 *   - session expired   -> expire the order
 *   - Stripe unreachable -> leave the order alone and try again next run
 *
 * Safe to run on several workers at once: every state change is a conditional update.
 */
import type Stripe from "stripe";
import {
  findExpiredPendingOrders,
  expireOrderAndReleaseStock,
} from "../orders/order.repository.js";
import { expireCheckoutSession } from "./stripe.service.js";
import { applyPaidSession } from "./payment.service.js";
import { EXPIRY_GRACE_MINUTES } from "./payment.constants.js";
import { logger } from "../../common/logger.js";

export interface ExpirySweepResult {
  /** Orders expired and their stock released. */
  expired: number;
  /** Orders found to be paid on Stripe and marked PAID. */
  recoveredPaid: number;
  /** Orders left for the next run (Stripe unreachable, async payment pending, errors). */
  skipped: number;
}

export interface ExpirySweepOptions {
  now?: Date;
  limit?: number;
  /** Injectable for tests; defaults to the real Stripe call. */
  closeSession?: (sessionId: string) => Promise<Stripe.Checkout.Session>;
}

/**
 * Processes one batch of overdue PENDING_PAYMENT orders.
 *
 * Each order is handled independently: one failure is logged and skipped, it never
 * blocks the rest of the batch.
 */
export async function expireStaleOrders(
  options: ExpirySweepOptions = {},
): Promise<ExpirySweepResult> {
  const now = options.now ?? new Date();
  const closeSession = options.closeSession ?? expireCheckoutSession;
  const cutoff = new Date(now.getTime() - EXPIRY_GRACE_MINUTES * 60_000);

  const orders = await findExpiredPendingOrders(cutoff, options.limit ?? 50);
  const result: ExpirySweepResult = { expired: 0, recoveredPaid: 0, skipped: 0 };

  for (const order of orders) {
    try {
      const payment = order.payments[0];
      if (payment?.status === "PENDING" && payment.stripeSessionId) {
        // Close the session (no-op if already ended) and learn its final state.
        const session = await closeSession(payment.stripeSessionId);

        if (session.status === "complete") {
          if (session.payment_status === "paid") {
            const applied = await applyPaidSession(session, {
              eventId: `sweeper-reconcile:${session.id}`,
              eventType: "reconcile.expiry_sweeper",
            });
            if (applied.processed) result.recoveredPaid++;
            else result.skipped++; // recorded as NEEDS_RECONCILIATION
            logger.warn(
              { orderId: order.id, sessionId: session.id },
              "Sweeper found a paid session the webhook had not applied",
            );
          } else {
            // Completed but unpaid = a delayed payment method is still settling.
            result.skipped++;
            logger.warn(
              { orderId: order.id, sessionId: session.id },
              "Sweeper skipped order: payment still settling",
            );
          }
          continue;
        }
        if (session.status !== "expired") {
          // Still open after our expire attempt: never release payable stock.
          result.skipped++;
          logger.warn(
            { orderId: order.id, sessionId: session.id, status: session.status },
            "Sweeper skipped order: Stripe session is still open",
          );
          continue;
        }
      }

      const { expired } = await expireOrderAndReleaseStock(order.id);
      if (expired) {
        result.expired++;
        logger.info(
          { orderId: order.id, expiresAt: order.expiresAt },
          "Order expired by sweeper; reserved stock released",
        );
      }
    } catch (err) {
      result.skipped++;
      logger.error(
        { err, orderId: order.id },
        "Sweeper failed to process order; will retry next run",
      );
    }
  }

  if (orders.length > 0) logger.info(result, "Order expiry sweep finished");
  return result;
}
