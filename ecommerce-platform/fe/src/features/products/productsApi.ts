import { api } from "@/lib/api";
import type { Currency, Paginated, Pagination, Product, ProductStatus } from "@/types/api";

export type SortBy = "createdAt" | "price" | "name";
export type SortOrder = "asc" | "desc";

export interface ProductQuery {
  page?: number;
  limit?: number;
  search?: string;
  status?: ProductStatus;
  sortBy?: SortBy;
  sortOrder?: SortOrder;
}

export interface ProductInput {
  name: string;
  description: string;
  price: number;
  currency: Currency;
  stock: number;
}

interface Envelope<T> {
  status: "success";
  data: T;
}

/** Drops undefined/empty values so they don't become `?search=` in the URL (or the cache key). */
const cleanParams = (q: ProductQuery) =>
  Object.fromEntries(Object.entries(q).filter(([, v]) => v !== undefined && v !== ""));

export const productsApi = api.injectEndpoints({
  endpoints: (build) => ({
    getProducts: build.query<Paginated<Product>, ProductQuery>({
      query: (q) => ({ url: "/products", params: cleanParams(q) }),
      transformResponse: (res: Envelope<Product[]> & { pagination: Pagination }) => ({
        items: res.data,
        pagination: res.pagination,
      }),
      // One tag per product plus a LIST tag: creating a product invalidates the LIST,
      // editing one invalidates just that product (and lists showing it).
      providesTags: (result) => [
        { type: "Product" as const, id: "LIST" },
        ...(result?.items.map((p) => ({ type: "Product" as const, id: p.id })) ?? []),
      ],
    }),

    getProduct: build.query<Product, string>({
      query: (id) => `/products/${encodeURIComponent(id)}`,
      transformResponse: (res: Envelope<Product>) => res.data,
      providesTags: (_r, _e, id) => [{ type: "Product", id }],
    }),

    createProduct: build.mutation<Product, ProductInput>({
      query: (body) => ({ url: "/products", method: "POST", body }),
      transformResponse: (res: Envelope<Product>) => res.data,
      invalidatesTags: [{ type: "Product", id: "LIST" }],
    }),

    updateProduct: build.mutation<Product, { id: string; patch: Partial<ProductInput> }>({
      query: ({ id, patch }) => ({ url: `/products/${id}`, method: "PATCH", body: patch }),
      transformResponse: (res: Envelope<Product>) => res.data,
      invalidatesTags: (_r, _e, { id }) => [{ type: "Product", id }],
    }),

    /**
     * OPTIMISTIC UPDATE: flip the status in every cached product list immediately,
     * then roll back if the server rejects it. The UI feels instant.
     */
    setProductStatus: build.mutation<Product, { id: string; status: ProductStatus }>({
      query: ({ id, status }) => ({
        url: `/products/${id}/status`,
        method: "PATCH",
        body: { status },
      }),
      transformResponse: (res: Envelope<Product>) => res.data,
      async onQueryStarted({ id, status }, { dispatch, queryFulfilled, getState }) {
        const patches = productsApi.util
          .selectInvalidatedBy(getState(), [{ type: "Product", id }])
          .filter((entry) => entry.endpointName === "getProducts")
          .map((entry) =>
            dispatch(
              productsApi.util.updateQueryData(
                "getProducts",
                entry.originalArgs as ProductQuery,
                (draft) => {
                  const p = draft.items.find((x) => x.id === id);
                  if (p) p.status = status;
                },
              ),
            ),
          );
        try {
          await queryFulfilled;
        } catch {
          patches.forEach((p) => p.undo()); // rollback
        }
      },
      invalidatesTags: (_r, _e, { id }) => [{ type: "Product", id }],
    }),
  }),
});

export const {
  useGetProductsQuery,
  useGetProductQuery,
  useCreateProductMutation,
  useUpdateProductMutation,
  useSetProductStatusMutation,
  usePrefetch,
} = productsApi;
