import { useEffect, useState } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { useDocumentTitle } from "@/hooks/useDocumentTitle";
import { formatMoney, shortId } from "@/lib/format";
import { Spinner } from "@/components/ui/Spinner";
import { ErrorState } from "@/components/ui/States";
import { StatusBadge } from "@/components/ui/StatusBadge";
import { useGetPaymentStatusQuery } from "@/features/orders/ordersApi";

const POLL_MS = 2000;
const MAX_WAIT_MS = 60_000;

/**
 * Stripe sends the browser here after checkout. The URL (`?result=success`) is NOT
 * proof of payment; anyone can type it. We POLL the API, whose state is only changed
 * by Stripe's signed webhook, until the order leaves PENDING_PAYMENT or we give up.
 */
export default function CheckoutReturnPage() {
  useDocumentTitle("Payment status");
  const [params] = useSearchParams();
  const orderId = params.get("order_id") ?? "";
  const cancelled = params.get("result") === "cancelled";
  const [timedOut, setTimedOut] = useState(false);

  const { data, error, refetch } = useGetPaymentStatusQuery(orderId, { skip: !orderId });
  const settled = !!data && data.orderStatus !== "PENDING_PAYMENT";
  const shouldPoll = !cancelled && !settled && !timedOut && !error;

  // Polling: RTK Query re-runs the query every POLL_MS while `pollingInterval` > 0.
  useGetPaymentStatusQuery(orderId, {
    skip: !orderId || !shouldPoll,
    pollingInterval: shouldPoll ? POLL_MS : 0,
    skipPollingIfUnfocused: true,
  });

  useEffect(() => {
    if (!shouldPoll) return;
    const id = setTimeout(() => setTimedOut(true), MAX_WAIT_MS);
    return () => clearTimeout(id);
  }, [shouldPoll]);

  if (!orderId) return <ErrorState error={new Error("Missing order reference.")} />;
  if (error) return <ErrorState error={error} onRetry={refetch} />;

  return (
    <section className="card checkout-return">
      {cancelled ? (
        <>
          <h1>Payment cancelled</h1>
          <p>No money was taken. Your stock stays reserved until the order expires.</p>
        </>
      ) : !data || !settled ? (
        timedOut ? (
          <>
            <h1>Still waiting for confirmation</h1>
            <p>Stripe hasn't confirmed this payment yet. Check the order page again in a minute.</p>
          </>
        ) : (
          <>
            <Spinner size={36} label="Confirming payment" />
            <h1>Confirming your payment…</h1>
            <p className="muted">
              We are waiting for Stripe to confirm. This usually takes a few seconds.
            </p>
          </>
        )
      ) : data.orderStatus === "PAID" ? (
        <>
          <h1>Thank you! 🎉</h1>
          <p>
            Payment of <strong>{formatMoney(data.totalAmount, data.currency)}</strong> confirmed.
          </p>
        </>
      ) : (
        <>
          <h1>Order {data.orderStatus.toLowerCase()}</h1>
          <StatusBadge status={data.orderStatus} />
        </>
      )}
      <p>
        <Link to={`/orders/${orderId}`} className="btn btn-secondary btn-md">
          View order #{shortId(orderId)}
        </Link>
      </p>
    </section>
  );
}
