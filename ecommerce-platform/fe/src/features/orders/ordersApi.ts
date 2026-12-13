import { api } from "@/lib/api";
import type {
  CheckoutSession,
  Order,
  OrderStatus,
  Paginated,
  Pagination,
  PaymentState,
} from "@/types/api";

interface Envelope<T> {
  status: "success";
  message?: string;
  data: T;
}

export interface OrderQuery {
  page?: number;
  limit?: number;
  status?: OrderStatus;
}

export interface CreateOrderInput {
  items: { productId: string; quantity: number }[];
}

export const ordersApi = api.injectEndpoints({
  endpoints: (build) => ({
    getOrders: build.query<Paginated<Order>, OrderQuery>({
      query: (params) => ({
        url: "/orders",
        params: Object.fromEntries(Object.entries(params).filter(([, v]) => v !== undefined)),
      }),
      transformResponse: (res: Envelope<Order[]> & { pagination: Pagination }) => ({
        items: res.data,
        pagination: res.pagination,
      }),
      providesTags: (result) => [
        { type: "Order" as const, id: "LIST" },
        ...(result?.items.map((o) => ({ type: "Order" as const, id: o.id })) ?? []),
      ],
    }),

    getOrder: build.query<Order, string>({
      query: (id) => `/orders/${encodeURIComponent(id)}`,
      transformResponse: (res: Envelope<Order>) => res.data,
      providesTags: (_r, _e, id) => [{ type: "Order", id }],
    }),

    createOrder: build.mutation<Order, CreateOrderInput>({
      query: (body) => ({ url: "/orders", method: "POST", body }),
      transformResponse: (res: Envelope<Order>) => res.data,
      // Stock changed on the server: refresh order lists AND every product cache.
      invalidatesTags: [{ type: "Order", id: "LIST" }, "Product"],
    }),

    /** OPTIMISTIC UPDATE on the order detail cache, with rollback on failure. */
    cancelOrder: build.mutation<Order, string>({
      query: (id) => ({ url: `/orders/${id}/cancel`, method: "POST" }),
      transformResponse: (res: Envelope<Order>) => res.data,
      async onQueryStarted(id, { dispatch, queryFulfilled }) {
        const patch = dispatch(
          ordersApi.util.updateQueryData("getOrder", id, (draft) => {
            draft.status = "CANCELLED";
          }),
        );
        try {
          await queryFulfilled;
        } catch {
          patch.undo();
        }
      },
      invalidatesTags: (_r, _e, id) => [{ type: "Order", id }, { type: "Payment", id }, "Product"],
    }),

    startCheckout: build.mutation<CheckoutSession, string>({
      query: (orderId) => ({ url: `/orders/${orderId}/checkout`, method: "POST" }),
      transformResponse: (res: Envelope<CheckoutSession>) => res.data,
      invalidatesTags: (_r, _e, id) => [{ type: "Payment", id }],
    }),

    /** Server-side payment truth. The page polls this after Stripe redirects back. */
    getPaymentStatus: build.query<PaymentState, string>({
      query: (orderId) => `/orders/${encodeURIComponent(orderId)}/payment`,
      transformResponse: (res: Envelope<PaymentState>) => res.data,
      providesTags: (_r, _e, id) => [{ type: "Payment", id }],
      // When the payment flips to PAID, the cached order is stale too.
      async onQueryStarted(orderId, { dispatch, queryFulfilled }) {
        try {
          const { data } = await queryFulfilled;
          if (data.orderStatus !== "PENDING_PAYMENT") {
            dispatch(
              ordersApi.util.updateQueryData("getOrder", orderId, (draft) => {
                draft.status = data.orderStatus;
              }),
            );
          }
        } catch {
          /* handled by the component */
        }
      },
    }),
  }),
});

export const {
  useGetOrdersQuery,
  useGetOrderQuery,
  useCreateOrderMutation,
  useCancelOrderMutation,
  useStartCheckoutMutation,
  useGetPaymentStatusQuery,
} = ordersApi;
