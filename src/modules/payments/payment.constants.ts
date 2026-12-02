/**
 * Timing rules shared by checkout, the Stripe session and the expiry sweeper.
 *
 * Timeline of one order (60 minute reservation, see order.repository.ts):
 *
 *   created ──── checkout allowed ────┤ ... Stripe session ends ──┤ reservation ends ──┤ sweeper
 *                                       (expiresAt - 5 min)          (expiresAt)        (+ grace)
 *
 * The Stripe session always ends BEFORE the reservation, so a customer can never
 * pay for stock that has already been released.
 */

/** Stripe rejects a Checkout `expires_at` sooner than 30 minutes from now. */
export const STRIPE_MIN_SESSION_MINUTES = 30;

/** Stripe stops accepting payment this many minutes before our reservation ends. */
export const SESSION_END_BUFFER_MINUTES = 5;

/** Slack for clock skew and request latency when computing the session expiry. */
export const CHECKOUT_SAFETY_MINUTES = 1;

/**
 * Checkout needs at least this much reservation time left:
 * the Stripe minimum, plus the end buffer, plus slack.
 */
export const MIN_RESERVATION_MINUTES_FOR_CHECKOUT =
  STRIPE_MIN_SESSION_MINUTES + SESSION_END_BUFFER_MINUTES + CHECKOUT_SAFETY_MINUTES;

/** The sweeper waits this long after `expiresAt` before releasing a reservation. */
export const EXPIRY_GRACE_MINUTES = 2;

/** When the Stripe session for an order should stop accepting payment. */
export function stripeSessionEndsAt(orderExpiresAt: Date): Date {
  return new Date(orderExpiresAt.getTime() - SESSION_END_BUFFER_MINUTES * 60_000);
}
