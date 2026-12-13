import { useCallback, useEffect, useRef, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { useDebounce } from "@/hooks/useDebounce";
import { useDocumentTitle } from "@/hooks/useDocumentTitle";
import { Pagination } from "@/components/ui/Pagination";
import { EmptyState, ErrorState } from "@/components/ui/States";
import { useGetProductsQuery, type SortBy, type SortOrder } from "@/features/products/productsApi";
import { ProductCard, ProductCardSkeleton } from "@/features/products/ProductCard";

const PAGE_SIZE = 12;
const SORTS: Record<string, { label: string; sortBy: SortBy; sortOrder: SortOrder }> = {
  newest: { label: "Newest", sortBy: "createdAt", sortOrder: "desc" },
  "price-asc": { label: "Price: low to high", sortBy: "price", sortOrder: "asc" },
  "price-desc": { label: "Price: high to low", sortBy: "price", sortOrder: "desc" },
  name: { label: "Name A–Z", sortBy: "name", sortOrder: "asc" },
};

/**
 * Catalogue page.
 * URL AS STATE: page, search and sort live in the query string, so the view is
 * shareable, bookmarkable and survives reload and the back button.
 */
export default function ProductsPage() {
  useDocumentTitle("Shop");
  const [params, setParams] = useSearchParams();
  const page = Math.max(1, Number(params.get("page")) || 1);
  const sortKey = params.get("sort") && SORTS[params.get("sort")!] ? params.get("sort")! : "newest";
  const urlSearch = params.get("q") ?? "";

  // Local input state for snappy typing; the debounced value drives the URL (and the request).
  const [searchInput, setSearchInput] = useState(urlSearch);
  const debouncedSearch = useDebounce(searchInput.trim(), 350);

  const updateParams = useCallback(
    (changes: Record<string, string | null>) => {
      setParams(
        (prev) => {
          const next = new URLSearchParams(prev);
          for (const [k, v] of Object.entries(changes)) {
            if (v === null || v === "") next.delete(k);
            else next.set(k, v);
          }
          return next;
        },
        { replace: true },
      );
    },
    [setParams],
  );

  // Push the search into the URL only when the *debounced* value actually changes.
  const lastDebounced = useRef(debouncedSearch);
  useEffect(() => {
    if (lastDebounced.current === debouncedSearch) return;
    lastDebounced.current = debouncedSearch;
    updateParams({ q: debouncedSearch, page: null });
  }, [debouncedSearch, updateParams]);

  const sort = SORTS[sortKey]!;
  const { data, error, isLoading, isFetching, refetch } = useGetProductsQuery({
    page,
    limit: PAGE_SIZE,
    status: "ACTIVE",
    search: urlSearch || undefined,
    sortBy: sort.sortBy,
    sortOrder: sort.sortOrder,
  });

  const onPageChange = useCallback(
    (p: number) => {
      updateParams({ page: p === 1 ? null : String(p) });
      window.scrollTo({ top: 0, behavior: "smooth" });
    },
    [updateParams],
  );

  return (
    <section>
      <div className="page-header">
        <div>
          <h1>Shop</h1>
          <p className="muted">
            {data ? `${data.pagination.total} products` : "Browse the catalogue"}
          </p>
        </div>
        <div className="toolbar">
          <label className="sr-only" htmlFor="search">
            Search products
          </label>
          <input
            id="search"
            type="search"
            placeholder="Search products…"
            value={searchInput}
            onChange={(e) => setSearchInput(e.target.value)}
          />
          <label className="sr-only" htmlFor="sort">
            Sort by
          </label>
          <select
            id="sort"
            value={sortKey}
            onChange={(e) =>
              updateParams({
                sort: e.target.value === "newest" ? null : e.target.value,
                page: null,
              })
            }
          >
            {Object.entries(SORTS).map(([key, s]) => (
              <option key={key} value={key}>
                {s.label}
              </option>
            ))}
          </select>
        </div>
      </div>

      {error ? (
        <ErrorState error={error} onRetry={refetch} />
      ) : isLoading ? (
        <div className="grid">
          {Array.from({ length: 8 }, (_, i) => (
            <ProductCardSkeleton key={i} />
          ))}
        </div>
      ) : !data || data.items.length === 0 ? (
        <EmptyState
          title={urlSearch ? `No results for "${urlSearch}"` : "No products yet"}
          description={urlSearch ? "Try a different search term." : "Check back soon."}
        />
      ) : (
        <>
          {/* isFetching = background refetch; dim the stale data instead of flashing a spinner */}
          <div className={`grid ${isFetching ? "stale" : ""}`} aria-busy={isFetching}>
            {data.items.map((p) => (
              <ProductCard key={p.id} product={p} />
            ))}
          </div>
          <Pagination page={page} totalPages={data.pagination.totalPages} onChange={onPageChange} />
        </>
      )}
    </section>
  );
}
