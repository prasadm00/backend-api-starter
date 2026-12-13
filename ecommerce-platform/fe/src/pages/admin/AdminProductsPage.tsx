import { useState } from "react";
import { useDocumentTitle } from "@/hooks/useDocumentTitle";
import { useDebounce } from "@/hooks/useDebounce";
import { formatDate, formatMoney } from "@/lib/format";
import { Button } from "@/components/ui/Button";
import { Pagination } from "@/components/ui/Pagination";
import { EmptyState, ErrorState, Skeleton } from "@/components/ui/States";
import { StatusBadge } from "@/components/ui/StatusBadge";
import { useGetProductsQuery, useSetProductStatusMutation } from "@/features/products/productsApi";
import { ProductFormModal } from "@/features/admin/ProductFormModal";
import type { Product, ProductStatus } from "@/types/api";

export default function AdminProductsPage() {
  useDocumentTitle("Admin · Products");
  const [page, setPage] = useState(1);
  const [status, setStatus] = useState<ProductStatus | "">("");
  const [search, setSearch] = useState("");
  const debouncedSearch = useDebounce(search.trim());
  // Modal state: undefined = closed, null = create, Product = edit.
  const [editing, setEditing] = useState<Product | null | undefined>(undefined);

  const { data, error, isLoading, isFetching, refetch } = useGetProductsQuery({
    page,
    limit: 15,
    status: status || undefined,
    search: debouncedSearch || undefined,
  });
  const [setProductStatus] = useSetProductStatusMutation();

  return (
    <section>
      <div className="page-header">
        <div>
          <h1>Products</h1>
          <p className="muted">
            {data ? `${data.pagination.total} total` : "Manage the catalogue"}
          </p>
        </div>
        <Button onClick={() => setEditing(null)}>+ New product</Button>
      </div>

      <div className="toolbar">
        <input
          type="search"
          aria-label="Search products"
          placeholder="Search…"
          value={search}
          onChange={(e) => {
            setSearch(e.target.value);
            setPage(1);
          }}
        />
        <select
          aria-label="Filter by status"
          value={status}
          onChange={(e) => {
            setStatus(e.target.value as ProductStatus | "");
            setPage(1);
          }}
        >
          <option value="">All statuses</option>
          <option value="ACTIVE">Active</option>
          <option value="INACTIVE">Inactive</option>
        </select>
      </div>

      {error ? (
        <ErrorState error={error} onRetry={refetch} />
      ) : isLoading ? (
        <Skeleton height={300} />
      ) : !data?.items.length ? (
        <EmptyState title="No products match" />
      ) : (
        <>
          <div className={`card table-wrap ${isFetching ? "stale" : ""}`}>
            <table className="table">
              <thead>
                <tr>
                  <th scope="col">Name</th>
                  <th scope="col">Price</th>
                  <th scope="col">Stock</th>
                  <th scope="col">Status</th>
                  <th scope="col">Updated</th>
                  <th scope="col">
                    <span className="sr-only">Actions</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {data.items.map((p) => (
                  <tr key={p.id}>
                    <td>{p.name}</td>
                    <td>{formatMoney(p.price, p.currency)}</td>
                    <td>{p.stock}</td>
                    <td>
                      <StatusBadge status={p.status} />
                    </td>
                    <td className="muted small">{formatDate(p.updatedAt)}</td>
                    <td className="actions">
                      <Button size="sm" variant="secondary" onClick={() => setEditing(p)}>
                        Edit
                      </Button>
                      {/* Optimistic: the badge flips instantly, rolls back on error */}
                      <Button
                        size="sm"
                        variant="ghost"
                        onClick={() =>
                          setProductStatus({
                            id: p.id,
                            status: p.status === "ACTIVE" ? "INACTIVE" : "ACTIVE",
                          })
                        }
                      >
                        {p.status === "ACTIVE" ? "Deactivate" : "Activate"}
                      </Button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <Pagination page={page} totalPages={data.pagination.totalPages} onChange={setPage} />
        </>
      )}

      <ProductFormModal
        open={editing !== undefined}
        product={editing ?? null}
        onClose={() => setEditing(undefined)}
      />
    </section>
  );
}
