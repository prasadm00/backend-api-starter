import { Link, useSearchParams } from "react-router-dom";
import { useDocumentTitle } from "@/hooks/useDocumentTitle";
import { formatDate, formatMoney, shortId } from "@/lib/format";
import { Pagination } from "@/components/ui/Pagination";
import { EmptyState, ErrorState, Skeleton } from "@/components/ui/States";
import { StatusBadge } from "@/components/ui/StatusBadge";
import { useGetOrdersQuery } from "@/features/orders/ordersApi";
import type { OrderStatus } from "@/types/api";

const FILTERS: { value: OrderStatus | ""; label: string }[] = [
  { value: "", label: "All" },
  { value: "PENDING_PAYMENT", label: "Awaiting payment" },
  { value: "PAID", label: "Paid" },
  { value: "CANCELLED", label: "Cancelled" },
  { value: "EXPIRED", label: "Expired" },
];

export default function OrdersPage() {
  useDocumentTitle("Your orders");
  const [params, setParams] = useSearchParams();
  const page = Math.max(1, Number(params.get("page")) || 1);
  const status = (FILTERS.find((f) => f.value === params.get("status"))?.value || undefined) as
    OrderStatus | undefined;

  const { data, error, isLoading, isFetching, refetch } = useGetOrdersQuery({
    page,
    limit: 10,
    status,
  });

  const setFilter = (value: string) => setParams(value ? { status: value } : {});

  return (
    <section>
      <div className="page-header">
        <h1>Your orders</h1>
      </div>

      <div className="tabs" role="tablist" aria-label="Filter orders by status">
        {FILTERS.map((f) => (
          <button
            key={f.label}
            role="tab"
            aria-selected={(status ?? "") === f.value}
            className={`tab ${(status ?? "") === f.value ? "active" : ""}`}
            onClick={() => setFilter(f.value)}
          >
            {f.label}
          </button>
        ))}
      </div>

      {error ? (
        <ErrorState error={error} onRetry={refetch} />
      ) : isLoading ? (
        <div className="stack">
          {Array.from({ length: 4 }, (_, i) => (
            <Skeleton key={i} height={64} />
          ))}
        </div>
      ) : !data?.items.length ? (
        <EmptyState
          title="No orders here"
          description={status ? "Try another filter." : "When you place an order it shows up here."}
          action={
            <Link to="/" className="btn btn-primary btn-md">
              Go shopping
            </Link>
          }
        />
      ) : (
        <>
          <ul className={`order-list ${isFetching ? "stale" : ""}`}>
            {data.items.map((o) => (
              <li key={o.id}>
                <Link to={`/orders/${o.id}`} className="card order-row">
                  <div>
                    <strong>Order #{shortId(o.id)}</strong>
                    <span className="muted small">{formatDate(o.createdAt)}</span>
                  </div>
                  <span className="muted">
                    {o.items.reduce((n, i) => n + i.quantity, 0)} item(s)
                  </span>
                  <strong>{formatMoney(o.totalAmount, o.currency)}</strong>
                  <StatusBadge status={o.status} />
                </Link>
              </li>
            ))}
          </ul>
          <Pagination
            page={page}
            totalPages={data.pagination.totalPages}
            onChange={(p) =>
              setParams((prev) => {
                const next = new URLSearchParams(prev);
                next.set("page", String(p));
                return next;
              })
            }
          />
        </>
      )}
    </section>
  );
}
