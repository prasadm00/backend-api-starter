import {
  fetchBaseQuery,
  retry,
  type BaseQueryFn,
  type FetchArgs,
  type FetchBaseQueryError,
} from "@reduxjs/toolkit/query/react";
import { env } from "@/config/env";
import type { ApiError } from "@/types/api";
import { refreshAccessToken } from "@/lib/refresh";
import { sessionExpired, tokenRefreshed } from "@/features/auth/authSlice";
import type { RootState } from "@/app/store";

/**
 * The network layer, built as three composable pieces:
 *   1. rawBaseQuery     fetch + auth header + cookies + timeout
 *   2. withReauth       401 -> refresh token once -> replay request
 *   3. baseQuery        retry transient GET failures with exponential backoff
 * Every error leaving this file has the single `ApiError` shape.
 */

// ---- 1. Raw fetch -----------------------------------------------------------------
const rawBaseQuery = fetchBaseQuery({
  baseUrl: env.apiBaseUrl,
  credentials: "include", // send the HttpOnly refresh cookie
  timeout: 15_000,
  prepareHeaders: (headers, { getState }) => {
    const token = (getState() as RootState).auth.accessToken;
    if (token) headers.set("authorization", `Bearer ${token}`);
    return headers;
  },
});

const methodOf = (args: string | FetchArgs) =>
  (typeof args === "string" ? "GET" : (args.method ?? "GET")).toUpperCase();
const urlOf = (args: string | FetchArgs) => (typeof args === "string" ? args : args.url);

/** On these endpoints a 401 means "bad credentials", not "expired token". */
const isCredentialEndpoint = (url: string) => /^\/?auth\/(login|register|refresh)/.test(url);

/** Maps RTK's transport-error union onto the single `ApiError` shape the UI consumes. */
export function normalizeError(error: FetchBaseQueryError): ApiError {
  if (typeof error.status === "number") {
    const body = (error.data ?? {}) as {
      code?: string;
      message?: string;
      errors?: { field: string; message: string }[];
    };
    return {
      status: error.status,
      code: body.code ?? `HTTP_${error.status}`,
      message: body.message ?? "Something went wrong. Please try again.",
      fieldErrors: Array.isArray(body.errors) ? body.errors : undefined,
    };
  }
  switch (error.status) {
    case "TIMEOUT_ERROR":
      return {
        status: "TIMEOUT",
        code: "TIMEOUT",
        message: "The request timed out. Please try again.",
      };
    case "PARSING_ERROR":
      return {
        status: "PARSE",
        code: "BAD_RESPONSE",
        message: "Received an unexpected response from the server.",
      };
    default:
      return {
        status: "NETWORK",
        code: "NETWORK_ERROR",
        message: "Cannot reach the server. Check your connection.",
      };
  }
}

// ---- 2. Transparent re-authentication ---------------------------------------------
const baseQueryWithReauth: BaseQueryFn<string | FetchArgs, unknown, ApiError> = async (
  args,
  api,
  extra,
) => {
  let result = await rawBaseQuery(args, api, extra);

  const hadToken = !!(api.getState() as RootState).auth.accessToken;
  if (result.error?.status === 401 && hadToken && !isCredentialEndpoint(urlOf(args))) {
    const token = await refreshAccessToken(); // shared single-flight promise
    if (token) {
      api.dispatch(tokenRefreshed(token));
      result = await rawBaseQuery(args, api, extra); // replay with the new token
    } else {
      api.dispatch(sessionExpired());
    }
  }

  if (result.error) return { error: normalizeError(result.error), meta: result.meta };
  return { data: result.data, meta: result.meta };
};

// ---- 3. Retry (only where it is safe) ---------------------------------------------
/**
 * Retries idempotent GETs that failed on the network or with a 5xx.
 * Mutations are never retried automatically: replaying a POST could create two orders.
 */
export const baseQuery = retry(
  async (args: string | FetchArgs, api, extra: object) => {
    const result = await baseQueryWithReauth(args, api, extra);
    if (result.error) {
      const { status } = result.error;
      const transient =
        status === "NETWORK" ||
        status === "TIMEOUT" ||
        (typeof status === "number" && status >= 500);
      if (methodOf(args) !== "GET" || !transient) retry.fail(result.error, result.meta);
    }
    return result;
  },
  { maxRetries: 2 },
);
