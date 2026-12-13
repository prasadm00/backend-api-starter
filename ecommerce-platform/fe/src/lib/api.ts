import { createApi } from "@reduxjs/toolkit/query/react";
import { baseQuery } from "@/lib/baseQuery";

/**
 * The single RTK Query API slice. Feature folders add endpoints with `injectEndpoints`,
 * so each feature owns its calls while sharing one cache and one middleware.
 *
 * Tags drive cache invalidation: a mutation "invalidates" tags and every query that
 * "provides" one of them refetches automatically.
 */
export const api = createApi({
  reducerPath: "api",
  baseQuery,
  tagTypes: ["Product", "Order", "Payment"],
  keepUnusedDataFor: 60, // seconds an unused cache entry survives (fast back navigation)
  refetchOnFocus: true, // needs setupListeners() in the store
  refetchOnReconnect: true,
  endpoints: () => ({}),
});
