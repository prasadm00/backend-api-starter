import { useState } from "react";
import { Link, useParams } from "react-router-dom";
import { useAppDispatch } from "@/app/hooks";
import { useCountdown } from "@/hooks/useCountdown";
import { useDocumentTitle } from "@/hooks/useDocumentTitle";
import { formatCountdown, formatDate, formatMoney, shortId } from "@/lib/format";
import { Button } from "@/components/ui/Button";
import { ConfirmDialog } from "@/components/ui/ConfirmDialog";
import { ErrorState, Skeleton } from "@/components/ui/States";
import { StatusBadge } from "@/components/ui/StatusBadge";
import {
  useCancelOrderMutation,
  useGetOrderQuery,
  useGetPaymentStatusQuery,
  useStartCheckoutMutation,
} from "@/features/orders/ordersApi";
import { toast } from "@/features/ui/uiSlice";
import { redirectTo } from "@/lib/navigation";

export default function OrderDetailPage() {
  const { id = "" } = useParams();
  const dispatch = useAppDispatch();
  const { data: order, error, isLoading, refetch } = useGetOrderQuery(id);
  // Dependent query: `skip` until we know the order exists.
  const { data: payment } = useGetPaymentStatusQuery(id, { skip: !order });
  const [startCheckout, { isLoading: redirecting }] = useStartCheckoutMutation();
  const [cancelOrder, { isLoading: cancelling }] = useCancelOrderMutation();
  const [confirmOpen, setConfirmOpen] = useState(false);
  const remaining = useCountdown(order?.status === "PENDING_PAYMENT" ? order.expiresAt : undefined);
  useDocumentTitle(order ? `Order #${shortId(order.id)}` : "Order");

  if (isLoading) return <Skeleton height={240} />;
  if (error || !order)
    return <ErrorState error={error ?? new Error("Order not found")} onRetry={refetch} />;

  const pending = order.status === "PENDING_PAYMENT";
  const expired = pending && remaining === 0;
  // The API blocks cancelling once a Stripe Checkout was started.
  const checkoutStarted = payment ? payment.paymentStatus !== "NONE" : false;

  const pay = async () => {
    try {
      const { checkoutUrl } = await startCheckout(order.id).unwrap();
      // Full-page navigation to Stripe's hosted page (not a SPA route).
      redirectTo(checkoutUrl);
    } catch {
      /* toast shown by the global listener */
    }
  };

  const cancel = async () => {
    try {
      await cancelOrder(order.id).unwrap();
      dispatch(toast.success("Order cancelled and stock released."));
    } catch {
      /* optimistic update was rolled back; toast already shown */
    } finally {
      setConfirmOpen(false);
    }
  };

  return (
    <section className="stack">
      <nav aria-label="Breadcrumb" className="muted">
        <Link to="/orders">Orders</Link> / #{shortId(order.id)}
      </nav>
      <div className="page-header">
        <div>
          <h1>Order #{shortId(order.id)}</h1>
          <p className="muted">Placed {formatDate(order.createdAt)}</p>
        </div>
        <StatusBadge status={order.status} />
      </div>

      {pending && !expired && (
        <div className="callout callout-warning" role="status">
          Stock is reserved for <strong>{formatCountdown(remaining)}</strong>. Pay before it runs
          out.
        </div>
      )}
      {expired && (
        <div className="callout callout-danger" role="status">
          The reservation window has ended. The order will be expired by the server shortly.
        </div>
      )}

      <div className="card">
        <table className="table">
          <thead>
            <tr>
              <th scope="col">Product</th>
              <th scope="col">Qty</th>
              <th scope="col">Unit price</th>
              <th scope="col">Total</th>
            </tr>
          </thead>
          <tbody>
            {order.items.map((item) => (
              <tr key={item.id}>
                <td>
                  <Link to={`/products/${item.productId}`}>{item.product.name}</Link>
                </td>
                <td>{item.quantity}</td>
                <td>{formatMoney(item.unitPrice, order.currency)}</td>
                <td>{formatMoney(item.lineTotal, order.currency)}</td>
              </tr>
            ))}
          </tbody>
          <tfoot>
            <tr>
              <th scope="row" colSpan={3}>
                Total
              </th>
              <td>
                <strong>{formatMoney(order.totalAmount, order.currency)}</strong>
              </td>
            </tr>
          </tfoot>
        </table>
      </div>

      {payment && (
        <p className="muted">
          Payment status: <StatusBadge status={payment.paymentStatus} />
        </p>
      )}

      {pending && !expired && (
        <div className="row">
          <Button size="lg" onClick={pay} loading={redirecting}>
            {checkoutStarted ? "Resume payment" : "Pay now"}
          </Button>
          {!checkoutStarted && (
            <Button variant="secondary" size="lg" onClick={() => setConfirmOpen(true)}>
              Cancel order
            </Button>
          )}
        </div>
      )}

      <ConfirmDialog
        open={confirmOpen}
        title="Cancel this order?"
        confirmLabel="Cancel order"
        danger
        loading={cancelling}
        onConfirm={cancel}
        onCancel={() => setConfirmOpen(false)}
      >
        The reserved stock is released and this can't be undone.
      </ConfirmDialog>
    </section>
  );
}
