import { env } from "@/config/env";

/**
 * Exchanges the HttpOnly refresh cookie for a new access token.
 *
 * Single-flight: the backend ROTATES refresh tokens, so two parallel refreshes would
 * make the second fail (the first already consumed the cookie) and log the user out.
 * Every caller therefore shares one in-flight promise.
 *
 * Uses plain `fetch` (not RTK Query) so it can run inside the base query without
 * recursion, and from the bootstrap thunk before any token exists.
 */
let inflight: Promise<string | null> | null = null;

export function refreshAccessToken(): Promise<string | null> {
  inflight ??= doRefresh().finally(() => {
    inflight = null;
  });
  return inflight;
}

async function doRefresh(): Promise<string | null> {
  try {
    const res = await fetch(`${env.apiBaseUrl}/auth/refresh`, {
      method: "POST",
      credentials: "include",
    });
    if (!res.ok) return null;
    const body = (await res.json()) as { data?: { accessToken?: string } };
    return body.data?.accessToken ?? null;
  } catch {
    return null;
  }
}
